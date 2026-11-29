// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseXmlSync, type XmlElement } from "@modelscript/dsl/xml";

export interface ComputeProfileInfo {
  id: string;
  name: string;
  description: string;
  partition: string;
  cpus: number;
  memoryMb: number;
  gpus?: number | undefined;
  costCreditsPerHour: number;
}

export interface CaeCloudJobSubmission {
  solver: "calculix" | "su2" | "openfoam";
  title?: string | undefined;
  deck: {
    content: string;
    format: "inp" | "cfg";
  };
  geometry?:
    | {
        casHash: string;
        filename: string;
      }
    | undefined;
  options?:
    | {
        cores?: number | undefined;
        timeoutSeconds?: number | undefined;
        profile?: string | undefined;
        runner?: "auto" | "docker" | "host" | "fallback" | undefined;
      }
    | undefined;
}

export interface CaeCloudJobStatus {
  jobId: string;
  name: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  resultPath?: string | undefined;
  profile?: string | undefined;
  usage?:
    | {
        cpuSeconds?: number | undefined;
        peakMemoryMb?: number | undefined;
        gpuSeconds?: number | undefined;
        costCredits?: number | undefined;
      }
    | undefined;
}

/**
 * Client connector bridging VS Code custom editors to the @modelscript/api Cloud CAE solver backend.
 */
export class CaeCloudClient {
  private authToken?: string | undefined;

  constructor(
    private readonly apiBaseUrl = "https://modelscript.net/api/v1",
    authToken?: string,
  ) {
    this.authToken = authToken;
  }

  public setAuthToken(token?: string): void {
    this.authToken = token;
  }

  private isSecureOrLoopbackEndpoint(): boolean {
    try {
      const parsed = new URL(this.apiBaseUrl);
      if (parsed.protocol === "https:") return true;
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.authToken) {
      if (!this.isSecureOrLoopbackEndpoint()) {
        throw new Error(
          `Refusing to transmit Bearer token over cleartext HTTP to non-loopback endpoint '${this.apiBaseUrl}'. Use https:// instead.`,
        );
      }
      headers["Authorization"] = `Bearer ${this.authToken}`;
    }
    return headers;
  }

  /**
   * Fetches the available compute profiles (node configurations and cost rates) from the cluster.
   */
  public async getComputeProfiles(): Promise<ComputeProfileInfo[]> {
    const res = await fetch(`${this.apiBaseUrl}/cae/profiles`, {
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch compute profiles: ${res.statusText}`);
    }
    const data = (await res.json()) as { profiles: ComputeProfileInfo[] };
    return data.profiles;
  }

  /**
   * Fetches the user's available compute balance / credits.
   */
  public async getBalance(): Promise<{ balance: number }> {
    const res = await fetch(`${this.apiBaseUrl}/cae/balance`, {
      headers: this.buildHeaders(),
    }).catch(() => null);
    if (!res || !res.ok) {
      return { balance: 0 };
    }
    return (await res.json()) as { balance: number };
  }

  /**
   * Uploads raw mesh or CAD geometry to the cloud server with Content-Addressable Storage (CAS) deduplication.
   */
  public async uploadGeometry(fileBytes: Uint8Array, fileName: string): Promise<{ hash: string; cached: boolean }> {
    const formData = new FormData();
    const blob = new Blob([new Uint8Array(fileBytes)], { type: "application/octet-stream" });
    formData.append("file", blob, fileName);

    const res = await fetch(`${this.apiBaseUrl}/cae/upload`, {
      method: "POST",
      headers: this.buildHeaders(),
      body: formData,
    });

    if (!res.ok) {
      throw new Error(`CAS upload failed: ${res.statusText}`);
    }

    return (await res.json()) as { hash: string; cached: boolean };
  }

  /**
   * Submits a simulation job to the cloud solver queue.
   */
  public async submitJob(submission: CaeCloudJobSubmission): Promise<{ jobId: string }> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs`, {
      method: "POST",
      headers: this.buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(submission),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(`Job submission failed: ${err.error || res.statusText}`);
    }

    return (await res.json()) as { jobId: string };
  }

  /**
   * Polls the current status of a cloud simulation job.
   */
  public async getJobStatus(jobId: string): Promise<CaeCloudJobStatus> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}`, {
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch status for job ${jobId}`);
    }
    return (await res.json()) as CaeCloudJobStatus;
  }

  /**
   * Cancels a running job on the server.
   */
  public async cancelJob(jobId: string): Promise<boolean> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}`, {
      method: "DELETE",
      headers: this.buildHeaders(),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return !!body.cancelled;
  }

  /**
   * Fetches the synthesized UnstructuredGrid (.vtu) field result.
   */
  public async fetchResultsVtu(jobId: string): Promise<string> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}/results`, {
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Result .vtu not ready for job ${jobId}`);
    }
    return await res.text();
  }

  /**
   * Fetches 3D surface mesh and result fields (stress, displacement) formatted as FeaMeshPayload.
   */
  public async fetchMeshPayload(jobId: string): Promise<{
    type: string;
    time: number;
    geometry: { positions: number[]; indices: number[] };
    fields: { vonMisesStress: number[]; displacements: number[] };
    stats: { maxStress: number; maxDisplacement: number; safetyFactor: number };
  }> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}/mesh-payload`, {
      headers: this.buildHeaders(),
    });
    if (res.ok) {
      return await res.json();
    }
    // Fallback: fetch VTU XML and parse client-side
    const vtuXml = await this.fetchResultsVtu(jobId);
    return this.parseVtuXmlToPayload(vtuXml);
  }

  /**
   * Fetches scalar KPIs (convergence, max stress, max displacement) for a job.
   */
  public async fetchScalars(jobId: string): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}/scalars`, {
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Scalars not ready for job ${jobId}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  /**
   * Parses VTU XML text client-side into FeaMeshPayload structure.
   */
  public parseVtuXmlToPayload(vtuXml: string): {
    type: string;
    time: number;
    geometry: { positions: number[]; indices: number[] };
    fields: { vonMisesStress: number[]; displacements: number[] };
    stats: { maxStress: number; maxDisplacement: number; safetyFactor: number };
  } {
    const positions: number[] = [];
    const elements: number[] = [];
    const vonMisesStress: number[] = [];
    let maxStress = 0;
    const displacements: number[] = [];
    let maxDisp = 0;

    const xmlDoc = parseXmlSync(vtuXml);
    if (xmlDoc.root) {
      function walk(el: XmlElement): void {
        const tag = el.name.includes(":")
          ? el.name.slice(el.name.indexOf(":") + 1).toLowerCase()
          : el.name.toLowerCase();
        if (tag === "points") {
          for (const c of el.children) {
            const cTag = c.name.includes(":")
              ? c.name.slice(c.name.indexOf(":") + 1).toLowerCase()
              : c.name.toLowerCase();
            if (cTag === "dataarray") {
              const vals = c.text.trim().split(/\s+/).map(Number);
              for (const v of vals) if (!Number.isNaN(v)) positions.push(v);
            }
          }
        } else if (tag === "dataarray") {
          const nameAttr = el.attributes.find((a) => a.name.toLowerCase() === "name");
          const name = nameAttr?.value ?? "";
          if (name.toLowerCase() === "connectivity") {
            const vals = el.text.trim().split(/\s+/).map(Number);
            for (const v of vals) if (!Number.isNaN(v)) elements.push(v);
          } else if (/^(?:stress_vonmises|vonmisesstress|pressure)$/i.test(name)) {
            const vals = el.text.trim().split(/\s+/).map(Number);
            for (const v of vals) {
              if (!Number.isNaN(v)) {
                vonMisesStress.push(v);
                if (v > maxStress) maxStress = v;
              }
            }
          } else if (/^(?:displacement|velocity)$/i.test(name)) {
            const vals = el.text.trim().split(/\s+/).map(Number);
            for (let i = 0; i < vals.length; i += 3) {
              const dx = vals[i] || 0;
              const dy = vals[i + 1] || 0;
              const dz = vals[i + 2] || 0;
              displacements.push(dx, dy, dz);
              const mag = Math.hypot(dx, dy, dz);
              if (mag > maxDisp) maxDisp = mag;
            }
          }
        }
        for (const child of el.children) {
          walk(child);
        }
      }
      walk(xmlDoc.root);
    }

    const numNodes = positions.length / 3;
    const numElems = Math.floor(elements.length / 4);
    const surfaceIndices: number[] = [];
    if (numElems > 0) {
      const faceMap = new Map<string, { count: number; face: [number, number, number] }>();
      for (let e = 0; e < numElems; e++) {
        const base = e * 4;
        const n0 = elements[base + 0]!;
        const n1 = elements[base + 1]!;
        const n2 = elements[base + 2]!;
        const n3 = elements[base + 3]!;
        const faces: [number, number, number][] = [
          [n0, n2, n1],
          [n0, n1, n3],
          [n1, n2, n3],
          [n0, n3, n2],
        ];
        for (const f of faces) {
          const key = [f[0], f[1], f[2]].sort((a, b) => a - b).join("_");
          const entry = faceMap.get(key);
          if (entry) entry.count++;
          else faceMap.set(key, { count: 1, face: f });
        }
      }
      for (const { count, face } of faceMap.values()) {
        if (count === 1) surfaceIndices.push(face[0], face[1], face[2]);
      }
    }

    return {
      type: "fea-mesh",
      time: 0,
      geometry: {
        positions,
        indices: surfaceIndices.length > 0 ? surfaceIndices : Array.from({ length: numNodes }, (_, i) => i),
      },
      fields: {
        vonMisesStress,
        displacements,
      },
      stats: {
        maxStress,
        maxDisplacement: maxDisp,
        safetyFactor: maxStress > 0 ? Number((250e6 / maxStress).toFixed(2)) : 2.5,
      },
    };
  }

  /**
   * Connects to the real-time Server-Sent Events (SSE) telemetry stream for a job.
   */

  public connectTelemetry(
    jobId: string,
    onMessage: (event: Record<string, unknown>) => void,
    onError?: (err: unknown) => void,
  ): () => void {
    const controller = new AbortController();

    fetch(`${this.apiBaseUrl}/cae/jobs/${jobId}/events`, {
      signal: controller.signal,
      headers: this.buildHeaders({ Accept: "text/event-stream" }),
    })
      .then(async (response) => {
        if (!response.ok || !response.body) {
          throw new Error(`SSE stream failed: ${response.statusText}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop() || "";

          for (const part of parts) {
            const line = part.trim();
            if (line.startsWith("data:")) {
              try {
                const json = JSON.parse(line.slice(5).trim());
                onMessage(json);
              } catch {
                // Ignore parse errors on heartbeat
              }
            }
          }
        }
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          onError?.(err);
        }
      });

    return () => controller.abort();
  }
}
