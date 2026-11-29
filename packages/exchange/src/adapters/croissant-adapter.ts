// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/exchange — MLCommons Croissant 1.0 (`croissant.json`) Adapter.
 *
 * Bridges MLCommons Croissant 1.0 JSON-LD (`sc:Dataset`, `cr:FileObject`, `cr:RecordSet`, `cr:Field`)
 * with Frictionless Engineering Data Package (`DataPackageResourceDescriptor[]`) and Hierarchical BTX
 * training splits (`pretrain`, `sft`, `router-calib`, `alignment-dpo`, `alignment-rlvr`, `eval-heldout`).
 */

import type { DataPackageResourceDescriptor, DataPackageSchemaField } from "../lens/types.js";

export const CROISSANT_SPEC_URL = "http://mlcommons.org/croissant/1.0";

export type CroissantSplitRole =
  "pretrain" | "sft" | "router-calib" | "alignment-dpo" | "alignment-rlvr" | "eval-heldout";

export interface CroissantFileObject {
  "@type": "cr:FileObject";
  "@id": string;
  name: string;
  contentUrl: string;
  encodingFormat?: string | undefined;
  sha256?: string | undefined;
  contentSize?: string | undefined;
  description?: string | undefined;
}

export interface CroissantField {
  "@type": "cr:Field";
  "@id": string;
  name: string;
  description?: string | undefined;
  dataType: string;
  source?:
    | {
        fileObject?: { "@id": string } | undefined;
        extract?: { column?: string | undefined } | undefined;
      }
    | undefined;
  "msx:unit"?: string | undefined;
}

export interface CroissantRecordSet {
  "@type": "cr:RecordSet";
  "@id": string;
  name: string;
  description?: string | undefined;
  /** Optional ModelScript/ModelScript BTX split role tag (`pretrain`, `sft`, `router-calib`, `alignment-dpo`, `alignment-rlvr`, `eval-heldout`). */
  "msx:btxSplitRole"?: CroissantSplitRole | undefined;
  /** Optional formal gate threshold (`0..4`) required for examples in this split. */
  "msx:minFormalGates"?: number | undefined;
  field?: CroissantField[] | undefined;
}

export interface CroissantDatasetJsonLd {
  "@context": Record<string, unknown>;
  "@type": "sc:Dataset";
  conformsTo: string;
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  distribution: CroissantFileObject[];
  recordSet: CroissantRecordSet[];
}

export interface ParsedCroissantResult {
  name: string;
  version: string;
  license?: string | undefined;
  description?: string | undefined;
  resources: DataPackageResourceDescriptor[];
  btxSplits: Partial<
    Record<
      CroissantSplitRole,
      {
        recordSetId: string;
        resourceName: string;
        path: string;
        minFormalGates: number;
      }
    >
  >;
}

const VALID_SPLIT_ROLES = new Set<CroissantSplitRole>([
  "pretrain",
  "sft",
  "router-calib",
  "alignment-dpo",
  "alignment-rlvr",
  "eval-heldout",
]);

function croissantDataTypeToSchemaType(dt: string | undefined): DataPackageSchemaField["type"] {
  const normalized = (dt ?? "").toLowerCase();
  if (normalized.includes("integer") || normalized.includes("int")) return "integer";
  if (normalized.includes("float") || normalized.includes("double") || normalized.includes("number")) return "number";
  if (normalized.includes("bool")) return "boolean";
  if (normalized.includes("date") || normalized.includes("time")) return "datetime";
  return "string";
}

function schemaTypeToCroissantDataType(t: DataPackageSchemaField["type"]): string {
  switch (t) {
    case "integer":
      return "sc:Integer";
    case "number":
      return "sc:Float";
    case "boolean":
      return "sc:Boolean";
    case "datetime":
      return "sc:DateTime";
    default:
      return "sc:Text";
  }
}

function inferFormatFromMediaOrUrl(encodingFormat?: string, contentUrl?: string): string {
  const fmt = (encodingFormat ?? "").toLowerCase();
  if (fmt.includes("parquet")) return "parquet";
  if (fmt.includes("jsonl") || fmt.includes("ndjson")) return "jsonl";
  if (fmt.includes("json")) return "json";
  if (fmt.includes("csv")) return "csv";
  if (fmt.includes("arrow")) return "arrow";
  const ext = (contentUrl ?? "").split(".").pop()?.toLowerCase();
  if (ext && ["parquet", "jsonl", "json", "csv", "tsv", "arrow", "h5", "hdf5"].includes(ext)) {
    return ext;
  }
  return "jsonl";
}

function inferSplitRoleFromName(name: string): CroissantSplitRole | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("dpo") || lower.includes("preference")) return "alignment-dpo";
  if (lower.includes("rlvr") || lower.includes("grpo") || lower.includes("verifier")) return "alignment-rlvr";
  if (lower.includes("router") || lower.includes("calib") || lower.includes("anchor")) return "router-calib";
  if (lower.includes("eval") || lower.includes("heldout") || lower.includes("bench")) return "eval-heldout";
  if (lower.includes("sft") || lower.includes("instruct") || lower.includes("posttrain")) return "sft";
  if (lower.includes("pretrain") || lower.includes("corpus")) return "pretrain";
  return undefined;
}

/**
 * Parses an MLCommons Croissant 1.0 JSON-LD document into Frictionless
 * `DataPackageResourceDescriptor[]` and structured BTX split bindings.
 */
export function parseCroissantDataset(raw: unknown): ParsedCroissantResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid Croissant 1.0 document: expected a JSON-LD object.");
  }
  const doc = raw as Record<string, unknown>;
  const name = typeof doc["name"] === "string" && doc["name"].trim() ? doc["name"].trim() : "untitled-dataset";
  const version = typeof doc["version"] === "string" && doc["version"].trim() ? doc["version"].trim() : "0.1.0";
  const license = typeof doc["license"] === "string" ? doc["license"] : undefined;
  const description = typeof doc["description"] === "string" ? doc["description"] : undefined;

  const distribution = Array.isArray(doc["distribution"]) ? (doc["distribution"] as Record<string, unknown>[]) : [];
  const recordSets = Array.isArray(doc["recordSet"]) ? (doc["recordSet"] as Record<string, unknown>[]) : [];

  const fileById = new Map<string, CroissantFileObject>();
  for (const item of distribution) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item["@id"] === "string" ? item["@id"] : typeof item["name"] === "string" ? item["name"] : "";
    const contentUrl = typeof item["contentUrl"] === "string" ? item["contentUrl"] : "";
    if (!id || !contentUrl) continue;
    fileById.set(id, {
      "@type": "cr:FileObject",
      "@id": id,
      name: typeof item["name"] === "string" ? item["name"] : id,
      contentUrl,
      encodingFormat: typeof item["encodingFormat"] === "string" ? item["encodingFormat"] : undefined,
      sha256: typeof item["sha256"] === "string" ? item["sha256"] : undefined,
      contentSize: typeof item["contentSize"] === "string" ? item["contentSize"] : undefined,
      description: typeof item["description"] === "string" ? item["description"] : undefined,
    });
  }

  const resources: DataPackageResourceDescriptor[] = [];
  const seenResourcePaths = new Set<string>();
  const btxSplits: ParsedCroissantResult["btxSplits"] = {};

  for (const rs of recordSets) {
    if (!rs || typeof rs !== "object") continue;
    const rsId = typeof rs["@id"] === "string" ? rs["@id"] : typeof rs["name"] === "string" ? rs["name"] : "recordset";
    const rsName = typeof rs["name"] === "string" ? rs["name"] : rsId;
    const rawFields = Array.isArray(rs["field"]) ? (rs["field"] as Record<string, unknown>[]) : [];

    let linkedFile: CroissantFileObject | undefined;
    const schemaFields: DataPackageSchemaField[] = [];

    for (const f of rawFields) {
      if (!f || typeof f !== "object") continue;
      const src = f["source"] as Record<string, unknown> | undefined;
      const foRef = src?.["fileObject"] as Record<string, unknown> | undefined;
      const foId = typeof foRef?.["@id"] === "string" ? foRef["@id"] : undefined;
      if (!linkedFile && foId && fileById.has(foId)) {
        linkedFile = fileById.get(foId);
      }
      const fieldName = typeof f["name"] === "string" ? f["name"] : typeof f["@id"] === "string" ? f["@id"] : "field";
      schemaFields.push({
        name: fieldName,
        type: croissantDataTypeToSchemaType(typeof f["dataType"] === "string" ? f["dataType"] : undefined),
        description: typeof f["description"] === "string" ? f["description"] : undefined,
        unit: typeof f["msx:unit"] === "string" ? f["msx:unit"] : undefined,
      });
    }

    if (!linkedFile) {
      linkedFile =
        fileById.get(rsId) ??
        fileById.get(`file_${rsName}`) ??
        Array.from(fileById.values()).find((fo) => fo.name === rsName);
    }

    const resPath = linkedFile?.contentUrl ?? `${rsName}.jsonl`;
    if (!seenResourcePaths.has(resPath)) {
      seenResourcePaths.add(resPath);
      const parsedBytes =
        linkedFile?.contentSize && /^\d+/.test(linkedFile.contentSize)
          ? Number.parseInt(linkedFile.contentSize, 10)
          : undefined;

      resources.push({
        name: rsName,
        path: resPath,
        title: rsName,
        description: typeof rs["description"] === "string" ? rs["description"] : linkedFile?.description,
        profile: "croissant-recordset-resource",
        format: inferFormatFromMediaOrUrl(linkedFile?.encodingFormat, resPath),
        mediatype: linkedFile?.encodingFormat,
        bytes: Number.isFinite(parsedBytes) ? parsedBytes : undefined,
        hash: linkedFile?.sha256
          ? linkedFile.sha256.startsWith("sha256:")
            ? linkedFile.sha256
            : `sha256:${linkedFile.sha256}`
          : undefined,
        storage: resPath.startsWith("s3://") ? "s3" : "inline",
        schema: schemaFields.length > 0 ? { fields: schemaFields } : undefined,
      });
    }

    const explicitRole = typeof rs["msx:btxSplitRole"] === "string" ? rs["msx:btxSplitRole"] : undefined;
    const role: CroissantSplitRole | undefined =
      explicitRole && VALID_SPLIT_ROLES.has(explicitRole as CroissantSplitRole)
        ? (explicitRole as CroissantSplitRole)
        : inferSplitRoleFromName(rsName);

    if (role) {
      btxSplits[role] = {
        recordSetId: rsId,
        resourceName: rsName,
        path: resPath,
        minFormalGates: typeof rs["msx:minFormalGates"] === "number" ? rs["msx:minFormalGates"] : 4,
      };
    }
  }

  // Include any standalone FileObjects not yet referenced by a RecordSet
  for (const fo of fileById.values()) {
    if (seenResourcePaths.has(fo.contentUrl)) continue;
    seenResourcePaths.add(fo.contentUrl);
    resources.push({
      name: fo.name,
      path: fo.contentUrl,
      description: fo.description,
      profile: "croissant-file-resource",
      format: inferFormatFromMediaOrUrl(fo.encodingFormat, fo.contentUrl),
      mediatype: fo.encodingFormat,
      hash: fo.sha256 ? (fo.sha256.startsWith("sha256:") ? fo.sha256 : `sha256:${fo.sha256}`) : undefined,
      storage: fo.contentUrl.startsWith("s3://") ? "s3" : "inline",
    });
  }

  return { name, version, license, description, resources, btxSplits };
}

/**
 * Generates an MLCommons Croissant 1.0 JSON-LD document from Frictionless
 * `DataPackageResourceDescriptor[]` and optional BTX split role tags.
 */
export function buildCroissantDataset(options: {
  name: string;
  version: string;
  description?: string | undefined;
  license?: string | undefined;
  resources: DataPackageResourceDescriptor[];
  splitRolesByResourceName?: Record<string, CroissantSplitRole> | undefined;
}): CroissantDatasetJsonLd {
  const distribution: CroissantFileObject[] = [];
  const recordSet: CroissantRecordSet[] = [];

  for (const res of options.resources) {
    const fileId = `file_${res.name}`;
    const encodingFormat =
      res.mediatype ??
      (res.format === "parquet"
        ? "application/vnd.apache.parquet"
        : res.format === "csv"
          ? "text/csv"
          : "application/x-ndjson");

    distribution.push({
      "@type": "cr:FileObject",
      "@id": fileId,
      name: res.name,
      contentUrl: res.path,
      encodingFormat,
      ...(res.hash ? { sha256: res.hash.replace(/^sha256:/, "") } : {}),
      ...(res.bytes !== undefined ? { contentSize: `${res.bytes} B` } : {}),
      ...(res.description ? { description: res.description } : {}),
    });

    const role = options.splitRolesByResourceName?.[res.name] ?? inferSplitRoleFromName(res.name);
    const fields: CroissantField[] = (res.schema?.fields ?? []).map((f) => ({
      "@type": "cr:Field",
      "@id": `${res.name}/${f.name}`,
      name: f.name,
      dataType: schemaTypeToCroissantDataType(f.type),
      ...(f.description ? { description: f.description } : {}),
      ...(f.unit ? { "msx:unit": f.unit } : {}),
      source: {
        fileObject: { "@id": fileId },
        extract: { column: f.name },
      },
    }));

    recordSet.push({
      "@type": "cr:RecordSet",
      "@id": `rs_${res.name}`,
      name: res.name,
      ...(res.description ? { description: res.description } : {}),
      ...(role ? { "msx:btxSplitRole": role, "msx:minFormalGates": 4 } : {}),
      field: fields,
    });
  }

  return {
    "@context": {
      "@language": "en",
      "@vocab": "https://schema.org/",
      cr: "http://mlcommons.org/croissant/",
      sc: "https://schema.org/",
      msx: "https://modelscript.org/ns/btx#",
      conformsTo: "http://purl.org/dc/terms/conformsTo",
      recordSet: "cr:recordSet",
      field: "cr:field",
      source: "cr:source",
      fileObject: "cr:fileObject",
      extract: "cr:extract",
      dataType: { "@id": "cr:dataType", "@type": "@vocab" },
    },
    "@type": "sc:Dataset",
    conformsTo: CROISSANT_SPEC_URL,
    name: options.name,
    version: options.version,
    ...(options.description ? { description: options.description } : {}),
    ...(options.license ? { license: options.license } : {}),
    distribution,
    recordSet,
  };
}
