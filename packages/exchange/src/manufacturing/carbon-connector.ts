// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/exchange — Carbon ERP / MES / QMS Connector (`crbnos/carbon`).
 *
 * Provides REST/MCP integration for engineering BoM synchronization,
 * production work-order creation, QIF/metrology inspection & NCR logging,
 * and real-time inventory status queries over an injectable `fetch` transport.
 */

export interface CarbonFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string | undefined;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type CarbonFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<CarbonFetchResponse>;

export interface CarbonErpConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly companyId?: string | undefined;
  readonly apiPrefix?: string | undefined;
  readonly fetch?: CarbonFetchLike | undefined;
}

export interface CarbonBomRow {
  readonly partNumber: string;
  readonly name?: string | undefined;
  readonly revision?: string | undefined;
  readonly quantity: number;
  readonly unitOfMeasure?: string | undefined;
  readonly makeOrBuy?: "make" | "buy" | "phantom" | undefined;
  readonly material?: string | undefined;
  readonly notes?: string | undefined;
  readonly children?: readonly CarbonBomRow[] | undefined;
}

export interface CarbonBomPayload {
  readonly rootPartNumber: string;
  readonly rootName?: string | undefined;
  readonly revision: string;
  readonly effectiveDate?: string | undefined;
  readonly status?: "draft" | "released" | "obsolete" | undefined;
  readonly description?: string | undefined;
  readonly items: readonly CarbonBomRow[];
}

export interface FlattenedBomEdge {
  readonly level: number;
  readonly sequence: number;
  readonly parentPartNumber: string;
  readonly parentRevision: string;
  readonly childPartNumber: string;
  readonly childRevision: string;
  readonly quantity: number;
  readonly unitOfMeasure: string;
  readonly makeOrBuy: "make" | "buy" | "phantom";
  readonly material?: string | undefined;
}

export interface CarbonBomSyncResult {
  readonly ok: boolean;
  readonly rootPartNumber: string;
  readonly revision: string;
  readonly partsSynced: number;
  readonly bomRowsSynced: number;
  readonly flattenedRows: readonly FlattenedBomEdge[];
  readonly serverResponse: Record<string, unknown>;
}

export interface CarbonRoutingStep {
  readonly sequence: number;
  readonly operationName: string;
  readonly workCenter: string;
  readonly processType?: "3d_print" | "cnc" | "assembly" | "inspection" | "other" | undefined;
  readonly setupMinutes?: number | undefined;
  readonly runMinutesPerUnit?: number | undefined;
  readonly instructions?: string | undefined;
}

export interface CarbonJobPayload {
  readonly partNumber: string;
  readonly revision: string;
  readonly quantity: number;
  readonly dueDate: string;
  readonly jobNumber?: string | undefined;
  readonly priority?: "low" | "normal" | "high" | "urgent" | undefined;
  readonly notes?: string | undefined;
  readonly routingSteps?: readonly CarbonRoutingStep[] | undefined;
  readonly slicerEstimate?:
    | {
        readonly estimatedTimeSeconds?: number | null | undefined;
        readonly filamentMassGrams?: number | null | undefined;
        readonly layerCount?: number | null | undefined;
      }
    | undefined;
}

export interface CarbonWorkOrderResult {
  readonly ok: boolean;
  readonly jobId: string | null;
  readonly jobNumber: string | null;
  readonly partNumber: string;
  readonly revision: string;
  readonly quantity: number;
  readonly dueDate: string;
  readonly routingStepCount: number;
  readonly status: string;
  readonly serverResponse: Record<string, unknown>;
}

export interface CarbonQualityCharacteristic {
  readonly id: string;
  readonly name: string;
  readonly characteristicType?: "dimension" | "gdt" | "surface" | "visual" | "functional" | undefined;
  readonly nominal?: number | undefined;
  readonly upperTolerance?: number | undefined;
  readonly lowerTolerance?: number | undefined;
  readonly measuredValue?: number | undefined;
  readonly unit?: string | undefined;
  readonly passed?: boolean | undefined;
  readonly notes?: string | undefined;
}

export interface CarbonQualityPayload {
  readonly partNumber: string;
  readonly revision?: string | undefined;
  readonly jobNumber?: string | undefined;
  readonly lotNumber?: string | undefined;
  readonly inspector?: string | undefined;
  readonly qifDocumentId?: string | undefined;
  readonly createNcrOnFail?: boolean | undefined;
  readonly characteristics: readonly CarbonQualityCharacteristic[];
}

export interface EvaluatedQualityCharacteristic extends CarbonQualityCharacteristic {
  readonly passed: boolean;
  readonly deviation: number | null;
}

export interface CarbonQualityResult {
  readonly ok: boolean;
  readonly inspectionId: string | null;
  readonly overallVerdict: "pass" | "fail";
  readonly totalCharacteristics: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly failedCharacteristicIds: readonly string[];
  readonly ncrCreated: boolean;
  readonly ncrId: string | null;
  readonly characteristics: readonly EvaluatedQualityCharacteristic[];
  readonly serverResponse: Record<string, unknown>;
}

export interface CarbonInventoryItem {
  readonly partNumber: string;
  readonly quantityOnHand: number;
  readonly quantityAllocated: number;
  readonly quantityAvailable: number;
  readonly unitOfMeasure: string;
  readonly warehouseLocation: string | null;
  readonly reorderPoint: number | null;
}

export interface CarbonInventoryStatusResult {
  readonly ok: boolean;
  readonly items: readonly CarbonInventoryItem[];
  readonly missingPartNumbers: readonly string[];
  readonly raw: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function evaluateCharacteristic(c: CarbonQualityCharacteristic): EvaluatedQualityCharacteristic {
  let deviation: number | null = null;
  if (c.nominal !== undefined && c.measuredValue !== undefined) {
    deviation = Math.round((c.measuredValue - c.nominal) * 1_000_000) / 1_000_000;
  }

  let passed: boolean;
  if (c.passed !== undefined) {
    passed = c.passed;
  } else if (c.nominal !== undefined && c.measuredValue !== undefined) {
    const upperBound = c.nominal + Math.abs(c.upperTolerance ?? 0);
    const lowerDelta = c.lowerTolerance ?? 0;
    const lowerBound = lowerDelta <= 0 ? c.nominal + lowerDelta : c.nominal - lowerDelta;
    const eps = 1e-9;
    passed = c.measuredValue >= lowerBound - eps && c.measuredValue <= upperBound + eps;
  } else {
    passed = false;
  }

  return {
    ...c,
    passed,
    deviation,
  };
}

/**
 * REST/MCP client for `crbnos/carbon` ERP, MES, and QMS workflows.
 */
export class CarbonErpConnector {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly companyId?: string | undefined;
  private readonly apiPrefix: string;
  private readonly fetchImpl: CarbonFetchLike;

  constructor(config: CarbonErpConfig) {
    if (!config.baseUrl.trim()) {
      throw new Error("CarbonErpConnector baseUrl must be non-empty.");
    }
    if (!config.apiKey.trim()) {
      throw new Error("CarbonErpConnector apiKey must be non-empty.");
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.companyId = config.companyId;
    const prefix = (config.apiPrefix ?? "/api/v1").trim();
    this.apiPrefix = prefix.startsWith("/") ? prefix.replace(/\/+$/, "") : `/${prefix.replace(/\/+$/, "")}`;
    this.fetchImpl = config.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  private async requestJson(
    method: "GET" | "POST" | "PUT" | "PATCH",
    endpointPath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const normalizedPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
    const url = `${this.baseUrl}${this.apiPrefix}${normalizedPath}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (this.companyId) {
      headers["X-Carbon-Company-Id"] = this.companyId;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const resp = await this.fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Carbon API ${method} ${normalizedPath} failed (${resp.status}): ${errText}`);
    }

    const parsed = await resp.json();
    return asRecord(parsed);
  }

  /**
   * Synchronizes parts, nested multi-level BoM rows, and revision metadata to Carbon Engineering.
   */
  public async syncBom(bom: CarbonBomPayload): Promise<CarbonBomSyncResult> {
    if (!bom.rootPartNumber.trim()) {
      throw new Error("syncBom requires a non-empty rootPartNumber.");
    }
    if (!bom.revision.trim()) {
      throw new Error("syncBom requires a non-empty revision.");
    }

    const partMap = new Map<
      string,
      {
        partNumber: string;
        name: string;
        revision: string;
        unitOfMeasure: string;
        makeOrBuy: "make" | "buy" | "phantom";
        material?: string | undefined;
      }
    >();
    const flattenedRows: FlattenedBomEdge[] = [];

    partMap.set(`${bom.rootPartNumber}@${bom.revision}`, {
      partNumber: bom.rootPartNumber,
      name: bom.rootName ?? bom.rootPartNumber,
      revision: bom.revision,
      unitOfMeasure: "EA",
      makeOrBuy: "make",
    });

    const walk = (
      rows: readonly CarbonBomRow[],
      parentPart: string,
      parentRev: string,
      level: number,
      ancestors: Set<string>,
    ): void => {
      rows.forEach((row, idx) => {
        if (!row.partNumber.trim()) {
          throw new Error(`BoM row at level ${level} index ${idx} has an empty partNumber.`);
        }
        if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
          throw new Error(`BoM row '${row.partNumber}' must have positive quantity (got ${row.quantity}).`);
        }
        const childRev = row.revision ?? bom.revision;
        const childKey = `${row.partNumber}@${childRev}`;
        if (ancestors.has(childKey)) {
          throw new Error(`Circular BoM reference detected for '${childKey}'.`);
        }

        if (!partMap.has(childKey)) {
          partMap.set(childKey, {
            partNumber: row.partNumber,
            name: row.name ?? row.partNumber,
            revision: childRev,
            unitOfMeasure: row.unitOfMeasure ?? "EA",
            makeOrBuy: row.makeOrBuy ?? "buy",
            ...(row.material !== undefined ? { material: row.material } : {}),
          });
        }

        flattenedRows.push({
          level,
          sequence: (idx + 1) * 10,
          parentPartNumber: parentPart,
          parentRevision: parentRev,
          childPartNumber: row.partNumber,
          childRevision: childRev,
          quantity: row.quantity,
          unitOfMeasure: row.unitOfMeasure ?? "EA",
          makeOrBuy: row.makeOrBuy ?? "buy",
          ...(row.material !== undefined ? { material: row.material } : {}),
        });

        if (row.children && row.children.length > 0) {
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(childKey);
          walk(row.children, row.partNumber, childRev, level + 1, nextAncestors);
        }
      });
    };

    const rootKey = `${bom.rootPartNumber}@${bom.revision}`;
    walk(bom.items, bom.rootPartNumber, bom.revision, 1, new Set([rootKey]));

    const parts = Array.from(partMap.values());
    const serverResponse = await this.requestJson("POST", "/engineering/boms/sync", {
      rootPartNumber: bom.rootPartNumber,
      rootName: bom.rootName ?? bom.rootPartNumber,
      revision: bom.revision,
      effectiveDate: bom.effectiveDate ?? new Date().toISOString().slice(0, 10),
      status: bom.status ?? "draft",
      description: bom.description,
      parts,
      flattenedRows,
      tree: bom.items,
    });

    return {
      ok: true,
      rootPartNumber: bom.rootPartNumber,
      revision: bom.revision,
      partsSynced: parts.length,
      bomRowsSynced: flattenedRows.length,
      flattenedRows,
      serverResponse,
    };
  }

  /**
   * Creates a production work order / job linked to a part revision, quantity, due date, and routing steps.
   */
  public async createWorkOrder(job: CarbonJobPayload): Promise<CarbonWorkOrderResult> {
    if (!job.partNumber.trim()) {
      throw new Error("createWorkOrder requires a non-empty partNumber.");
    }
    if (!job.revision.trim()) {
      throw new Error("createWorkOrder requires a non-empty revision.");
    }
    if (!Number.isFinite(job.quantity) || job.quantity <= 0) {
      throw new Error(`createWorkOrder quantity must be positive (got ${job.quantity}).`);
    }
    if (!job.dueDate.trim()) {
      throw new Error("createWorkOrder requires a non-empty dueDate.");
    }

    const sortedRouting = [...(job.routingSteps ?? [])].sort((a, b) => a.sequence - b.sequence);
    const serverResponse = await this.requestJson("POST", "/production/jobs", {
      partNumber: job.partNumber,
      revision: job.revision,
      quantity: job.quantity,
      dueDate: job.dueDate,
      jobNumber: job.jobNumber,
      priority: job.priority ?? "normal",
      notes: job.notes,
      routingSteps: sortedRouting,
      slicerEstimate: job.slicerEstimate,
    });

    const jobRecord = asRecord(serverResponse["job"] ?? serverResponse);
    return {
      ok: true,
      jobId: asNullableString(jobRecord["id"]) ?? asNullableString(serverResponse["jobId"]),
      jobNumber:
        asNullableString(jobRecord["jobNumber"]) ??
        asNullableString(serverResponse["jobNumber"]) ??
        job.jobNumber ??
        null,
      partNumber: job.partNumber,
      revision: job.revision,
      quantity: job.quantity,
      dueDate: job.dueDate,
      routingStepCount: sortedRouting.length,
      status: asNullableString(jobRecord["status"]) ?? "planned",
      serverResponse,
    };
  }

  /**
   * Maps QIF / metrology characteristics and pass/fail verdicts to Carbon QMS inspection records,
   * automatically opening a Non-Conformance Report (NCR) if any characteristic fails (unless disabled).
   */
  public async logQualityInspection(qif: CarbonQualityPayload): Promise<CarbonQualityResult> {
    if (!qif.partNumber.trim()) {
      throw new Error("logQualityInspection requires a non-empty partNumber.");
    }
    if (qif.characteristics.length === 0) {
      throw new Error("logQualityInspection requires at least one characteristic.");
    }

    const evaluated = qif.characteristics.map(evaluateCharacteristic);
    const failed = evaluated.filter((c) => !c.passed);
    const passedCount = evaluated.length - failed.length;
    const overallVerdict: "pass" | "fail" = failed.length === 0 ? "pass" : "fail";

    const inspectionResp = await this.requestJson("POST", "/quality/inspections", {
      partNumber: qif.partNumber,
      revision: qif.revision,
      jobNumber: qif.jobNumber,
      lotNumber: qif.lotNumber,
      inspector: qif.inspector ?? "modelscript-qif",
      qifDocumentId: qif.qifDocumentId,
      verdict: overallVerdict,
      passedCount,
      failedCount: failed.length,
      characteristics: evaluated,
    });

    const inspObj = asRecord(inspectionResp["inspection"] ?? inspectionResp);
    const inspectionId = asNullableString(inspObj["id"]) ?? asNullableString(inspectionResp["inspectionId"]);

    let ncrCreated = false;
    let ncrId: string | null = asNullableString(inspectionResp["ncrId"]);
    if (overallVerdict === "fail" && qif.createNcrOnFail !== false) {
      const ncrResp = await this.requestJson("POST", "/quality/ncrs", {
        partNumber: qif.partNumber,
        revision: qif.revision,
        jobNumber: qif.jobNumber,
        lotNumber: qif.lotNumber,
        inspectionId,
        qifDocumentId: qif.qifDocumentId,
        severity: "major",
        title: `QIF metrology failure on ${qif.partNumber} (${failed.length} failed characteristic(s))`,
        failedCharacteristics: failed,
      });
      const ncrObj = asRecord(ncrResp["ncr"] ?? ncrResp);
      ncrId = asNullableString(ncrObj["id"]) ?? asNullableString(ncrResp["ncrId"]) ?? ncrId;
      ncrCreated = true;
    }

    return {
      ok: true,
      inspectionId,
      overallVerdict,
      totalCharacteristics: evaluated.length,
      passedCount,
      failedCount: failed.length,
      failedCharacteristicIds: failed.map((c) => c.id),
      ncrCreated,
      ncrId,
      characteristics: evaluated,
      serverResponse: inspectionResp,
    };
  }

  /**
   * Queries Carbon inventory quantities (on-hand, allocated, available) for a list of part numbers.
   */
  public async getInventoryStatus(partNumbers: string[]): Promise<CarbonInventoryStatusResult> {
    const cleaned = partNumbers.map((p) => p.trim()).filter((p) => p.length > 0);
    if (cleaned.length === 0) {
      return {
        ok: true,
        items: [],
        missingPartNumbers: [],
        raw: { items: [] },
      };
    }

    const query = `partNumbers=${encodeURIComponent(cleaned.join(","))}`;
    const raw = await this.requestJson("GET", `/inventory/quantities?${query}`);
    const rawList = Array.isArray(raw["items"]) ? raw["items"] : Array.isArray(raw["data"]) ? raw["data"] : [];

    const items: CarbonInventoryItem[] = rawList.map((entry) => {
      const r = asRecord(entry);
      const onHand = asNumber(r["quantityOnHand"] ?? r["onHand"], 0);
      const allocated = asNumber(r["quantityAllocated"] ?? r["allocated"], 0);
      const available = asNullableNumber(r["quantityAvailable"] ?? r["available"]) ?? Math.max(0, onHand - allocated);
      return {
        partNumber: asNullableString(r["partNumber"]) ?? "",
        quantityOnHand: onHand,
        quantityAllocated: allocated,
        quantityAvailable: available,
        unitOfMeasure: asNullableString(r["unitOfMeasure"]) ?? "EA",
        warehouseLocation: asNullableString(r["warehouseLocation"] ?? r["location"]),
        reorderPoint: asNullableNumber(r["reorderPoint"]),
      };
    });

    const foundSet = new Set(items.map((i) => i.partNumber));
    const missingPartNumbers = cleaned.filter((p) => !foundSet.has(p));

    return {
      ok: true,
      items,
      missingPartNumbers,
      raw,
    };
  }
}
