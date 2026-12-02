// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Open-Tool DCC / CAD / ECAD / MATLAB JSON-RPC Bridge Layer.
 *
 * Provides injectable `BridgeRpcTransport` abstractions (HTTP JSON-RPC 2.0 and
 * persistent/stdio CLI JSON-RPC) and strongly-typed bridge clients for:
 *   - FreeCAD (`FreeCadBridge`)
 *   - Blender (`BlenderBridge`)
 *   - KiCad IPC (`KiCadIpcBridge`)
 *   - MATLAB (`MatlabBridge`)
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

// ── Transport & Error Contracts ──

export interface BridgeRpcTransport {
  request<TResult = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<TResult>;
  close(): Promise<void> | void;
}

export class BridgeRpcError extends Error {
  public readonly code: number;
  public readonly method: string;
  public readonly data?: unknown;

  constructor(message: string, code: number, method: string, data?: unknown) {
    super(message);
    this.name = "BridgeRpcError";
    this.code = code;
    this.method = method;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export interface HttpBridgeTransportOptions {
  headers?: Record<string, string> | undefined;
  defaultTimeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface CliBridgeTransportOptions {
  command: string;
  args?: string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  defaultTimeoutMs?: number | undefined;
}

export interface BridgeClientOptions {
  transport?: BridgeRpcTransport | undefined;
  endpoint?: string | undefined;
  headers?: Record<string, string> | undefined;
  cli?: CliBridgeTransportOptions | undefined;
  timeoutMs?: number | undefined;
}

function isBridgeRpcTransport(value: unknown): value is BridgeRpcTransport {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as BridgeRpcTransport).request === "function" &&
    typeof (value as BridgeRpcTransport).close === "function"
  );
}

// ── Built-in HTTP JSON-RPC 2.0 Transport ──

export class HttpJsonRpcTransport implements BridgeRpcTransport {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly inflightControllers = new Set<AbortController>();
  private nextId = 1;
  private closed = false;

  constructor(url: string, options: HttpBridgeTransportOptions = {}) {
    this.url = url;
    this.headers = options.headers ?? {};
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable; supply fetchImpl or a custom BridgeRpcTransport.");
    }
  }

  public async request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<TResult> {
    if (this.closed) {
      throw new BridgeRpcError(`Transport is closed; cannot invoke '${method}'.`, -32000, method);
    }

    const id = this.nextId++;
    const controller = new AbortController();
    this.inflightControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: params ?? {},
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new BridgeRpcError(
          `HTTP ${response.status} from '${this.url}' for '${method}'${text ? `: ${text}` : ""}`,
          response.status,
          method,
        );
      }

      const payload = (await response.json()) as {
        result?: TResult;
        error?: { code?: number; message?: string; data?: unknown };
      };

      if (payload.error) {
        throw new BridgeRpcError(
          payload.error.message ?? `RPC error invoking '${method}'`,
          payload.error.code ?? -32603,
          method,
          payload.error.data,
        );
      }

      return payload.result as TResult;
    } catch (err) {
      if (err instanceof BridgeRpcError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new BridgeRpcError(`RPC request '${method}' timed out after ${timeoutMs}ms`, -32001, method);
      }
      throw new BridgeRpcError(
        `RPC transport error calling '${method}': ${err instanceof Error ? err.message : String(err)}`,
        -32002,
        method,
      );
    } finally {
      clearTimeout(timer);
      this.inflightControllers.delete(controller);
    }
  }

  public close(): void {
    this.closed = true;
    for (const controller of this.inflightControllers) {
      controller.abort();
    }
    this.inflightControllers.clear();
  }
}

// ── Built-in CLI Stdio JSON-RPC 2.0 Transport ──

interface PendingCliCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CliJsonRpcTransport implements BridgeRpcTransport {
  private readonly options: CliBridgeTransportOptions;
  private readonly defaultTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCliCall>();

  constructor(options: CliBridgeTransportOptions) {
    this.options = options;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new BridgeRpcError("CLI bridge transport is closed.", -32000, "cli.spawn");
    }
    if (this.child) return this.child;

    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIdx = this.stdoutBuffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleStdoutLine(line);
        }
        newlineIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    child.on("error", (err) => {
      this.rejectAll(new BridgeRpcError(`CLI process error: ${err.message}`, -32002, "cli.process"));
    });

    child.on("exit", (code, signal) => {
      this.child = null;
      this.rejectAll(
        new BridgeRpcError(
          `CLI process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          -32003,
          "cli.exit",
        ),
      );
    });

    return child;
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const msg = parsed as {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string; data?: unknown };
    };
    if (typeof msg.id !== "number") return;
    const call = this.pending.get(msg.id);
    if (!call) return;
    this.pending.delete(msg.id);
    clearTimeout(call.timer);

    if (msg.error) {
      call.reject(
        new BridgeRpcError(
          msg.error.message ?? `CLI RPC error for '${call.method}'`,
          msg.error.code ?? -32603,
          call.method,
          msg.error.data,
        ),
      );
    } else {
      call.resolve(msg.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(err);
      this.pending.delete(id);
    }
  }

  public request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<TResult> {
    const child = this.ensureChild();
    const id = this.nextId++;

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeRpcError(`CLI RPC '${method}' timed out after ${timeoutMs}ms`, -32001, method));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as TResult),
        reject,
        timer,
      });

      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} });
      child.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
            reject(new BridgeRpcError(`Failed to write to CLI stdin: ${err.message}`, -32002, method));
          }
        }
      });
    });
  }

  public close(): void {
    this.closed = true;
    this.rejectAll(new BridgeRpcError("CLI bridge transport closed.", -32000, "cli.close"));
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // Ignore teardown failures
      }
      this.child = null;
    }
  }
}

export function createBridgeTransport(
  transportOrOptions: BridgeRpcTransport | BridgeClientOptions | string,
): BridgeRpcTransport {
  if (typeof transportOrOptions === "string") {
    return new HttpJsonRpcTransport(transportOrOptions);
  }
  if (isBridgeRpcTransport(transportOrOptions)) {
    return transportOrOptions;
  }
  if (transportOrOptions.transport) {
    return transportOrOptions.transport;
  }
  if (transportOrOptions.endpoint) {
    return new HttpJsonRpcTransport(transportOrOptions.endpoint, {
      headers: transportOrOptions.headers,
      defaultTimeoutMs: transportOrOptions.timeoutMs,
    });
  }
  if (transportOrOptions.cli) {
    return new CliJsonRpcTransport({
      ...transportOrOptions.cli,
      defaultTimeoutMs: transportOrOptions.cli.defaultTimeoutMs ?? transportOrOptions.timeoutMs,
    });
  }
  throw new Error("Bridge requires either an injectable BridgeRpcTransport, an HTTP endpoint URL, or CLI options.");
}

// ── Shared Base Bridge ──

export class BaseDccCadBridge {
  protected readonly transport: BridgeRpcTransport;
  protected readonly defaultTimeoutMs: number;
  private closed = false;

  constructor(transportOrOptions: BridgeRpcTransport | BridgeClientOptions | string, defaultTimeoutMs = 30_000) {
    this.transport = createBridgeTransport(transportOrOptions);
    this.defaultTimeoutMs =
      !isBridgeRpcTransport(transportOrOptions) &&
      typeof transportOrOptions === "object" &&
      transportOrOptions.timeoutMs !== undefined
        ? transportOrOptions.timeoutMs
        : defaultTimeoutMs;
  }

  public isClosed(): boolean {
    return this.closed;
  }

  protected async call<TResult>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<TResult> {
    if (this.closed) {
      throw new BridgeRpcError(`Bridge is closed; cannot invoke '${method}'.`, -32000, method);
    }
    return this.transport.request<TResult>(method, params ?? {}, timeoutMs ?? this.defaultTimeoutMs);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.transport.close();
  }
}

// ── FreeCAD Bridge ──

export interface FreeCadDocumentResult {
  document: string;
  label?: string;
  created: boolean;
}

export interface FreeCadFeatureSpec {
  type: string;
  name: string;
  properties?: Record<string, unknown> | undefined;
}

export interface FreeCadFeatureResult {
  document: string;
  name: string;
  type: string;
  recomputed?: boolean;
}

export interface FreeCadParameterResult {
  document: string;
  object: string;
  parameter: string;
  value: unknown;
  recomputed?: boolean;
}

export interface FreeCadExportResult {
  document: string;
  outputPath: string;
  format: "STEP";
  bytesWritten?: number;
  objectCount?: number;
}

export interface FreeCadPythonResult {
  stdout: string;
  stderr?: string;
  returnValue?: unknown;
}

export class FreeCadBridge extends BaseDccCadBridge {
  public createDocument(
    name: string,
    options?: { label?: string | undefined; timeoutMs?: number | undefined },
  ): Promise<FreeCadDocumentResult> {
    const params: Record<string, unknown> = { name };
    if (options?.label !== undefined) params["label"] = options.label;
    return this.call<FreeCadDocumentResult>("freecad.createDocument", params, options?.timeoutMs);
  }

  public addFeature(docName: string, feature: FreeCadFeatureSpec, timeoutMs?: number): Promise<FreeCadFeatureResult> {
    return this.call<FreeCadFeatureResult>(
      "freecad.addFeature",
      {
        document: docName,
        type: feature.type,
        name: feature.name,
        properties: feature.properties ?? {},
      },
      timeoutMs,
    );
  }

  public setParameter(
    docName: string,
    objectName: string,
    parameter: string,
    value: unknown,
    timeoutMs?: number,
  ): Promise<FreeCadParameterResult> {
    return this.call<FreeCadParameterResult>(
      "freecad.setParameter",
      {
        document: docName,
        object: objectName,
        parameter,
        value,
      },
      timeoutMs,
    );
  }

  public exportStep(
    docName: string,
    outputPath: string,
    options?: { objects?: string[] | undefined; timeoutMs?: number | undefined },
  ): Promise<FreeCadExportResult> {
    const params: Record<string, unknown> = { document: docName, outputPath };
    if (options?.objects !== undefined) params["objects"] = options.objects;
    return this.call<FreeCadExportResult>("freecad.exportStep", params, options?.timeoutMs);
  }

  public evalPython(
    code: string,
    options?: { docName?: string | undefined; timeoutMs?: number | undefined },
  ): Promise<FreeCadPythonResult> {
    const params: Record<string, unknown> = { code };
    if (options?.docName !== undefined) params["docName"] = options.docName;
    return this.call<FreeCadPythonResult>("freecad.evalPython", params, options?.timeoutMs);
  }
}

// ── Blender Bridge ──

export interface BlenderSceneInfo {
  sceneName: string;
  objectCount: number;
  objects: Array<{ name: string; type: string; location?: [number, number, number] }>;
  renderEngine?: string;
}

export interface BlenderMeshObjectSpec {
  name: string;
  vertices: Array<[number, number, number]>;
  faces: number[][];
  location?: [number, number, number] | undefined;
  collection?: string | undefined;
}

export interface BlenderObjectResult {
  name: string;
  vertexCount: number;
  faceCount: number;
  created: boolean;
}

export interface BlenderMaterialSpec {
  name: string;
  baseColor?: [number, number, number, number] | undefined;
  metallic?: number | undefined;
  roughness?: number | undefined;
  properties?: Record<string, unknown> | undefined;
}

export interface BlenderMaterialResult {
  objectName: string;
  materialName: string;
  assigned: boolean;
}

export interface BlenderRenderOptions {
  outputPath: string;
  engine?: "CYCLES" | "BLENDER_EEVEE_NEXT" | "BLENDER_EEVEE" | "WORKBENCH" | undefined;
  samples?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  camera?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface BlenderRenderResult {
  outputPath: string;
  engine: string;
  width: number;
  height: number;
  durationMs?: number;
}

export interface BlenderPythonResult {
  stdout: string;
  stderr?: string;
  returnValue?: unknown;
}

export class BlenderBridge extends BaseDccCadBridge {
  public getSceneInfo(options?: {
    sceneName?: string | undefined;
    timeoutMs?: number | undefined;
  }): Promise<BlenderSceneInfo> {
    const params: Record<string, unknown> = {};
    if (options?.sceneName !== undefined) params["sceneName"] = options.sceneName;
    return this.call<BlenderSceneInfo>("blender.getSceneInfo", params, options?.timeoutMs);
  }

  public createMeshObject(spec: BlenderMeshObjectSpec, timeoutMs?: number): Promise<BlenderObjectResult> {
    const params: Record<string, unknown> = {
      name: spec.name,
      vertices: spec.vertices,
      faces: spec.faces,
    };
    if (spec.location !== undefined) params["location"] = spec.location;
    if (spec.collection !== undefined) params["collection"] = spec.collection;
    return this.call<BlenderObjectResult>("blender.createMeshObject", params, timeoutMs);
  }

  public assignMaterial(
    objectName: string,
    material: BlenderMaterialSpec,
    timeoutMs?: number,
  ): Promise<BlenderMaterialResult> {
    return this.call<BlenderMaterialResult>(
      "blender.assignMaterial",
      {
        objectName,
        material,
      },
      timeoutMs,
    );
  }

  public renderViewport(options: BlenderRenderOptions): Promise<BlenderRenderResult> {
    const params: Record<string, unknown> = {
      outputPath: options.outputPath,
    };
    if (options.engine !== undefined) params["engine"] = options.engine;
    if (options.samples !== undefined) params["samples"] = options.samples;
    if (options.width !== undefined) params["width"] = options.width;
    if (options.height !== undefined) params["height"] = options.height;
    if (options.camera !== undefined) params["camera"] = options.camera;
    return this.call<BlenderRenderResult>("blender.renderViewport", params, options.timeoutMs);
  }

  public evalPython(code: string, options?: { timeoutMs?: number | undefined }): Promise<BlenderPythonResult> {
    return this.call<BlenderPythonResult>("blender.evalPython", { code }, options?.timeoutMs);
  }
}

// ── KiCad IPC Bridge ──

export interface KiCadBoardState {
  boardPath: string;
  footprintCount: number;
  netCount: number;
  trackCount: number;
  viaCount: number;
  footprints?: Array<{
    refDes: string;
    footprint: string;
    xMm: number;
    yMm: number;
    rotationDeg: number;
    layer: string;
  }>;
  nets?: string[];
}

export interface KiCadFootprintSyncItem {
  refDes: string;
  footprint: string;
  xMm: number;
  yMm: number;
  rotationDeg?: number | undefined;
  layer?: string | undefined;
  value?: string | undefined;
}

export interface KiCadSyncResult {
  updated: number;
  added: number;
  removed: number;
  warnings?: string[];
}

export interface KiCadDrcViolation {
  severity: "error" | "warning" | "info";
  type: string;
  description: string;
  xMm?: number;
  yMm?: number;
}

export interface KiCadDrcResult {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  violations: KiCadDrcViolation[];
}

export interface KiCadGerberExportResult {
  outputDir: string;
  files: string[];
  drillFiles?: string[];
}

export class KiCadIpcBridge extends BaseDccCadBridge {
  public getBoardState(options?: {
    boardPath?: string | undefined;
    includeNets?: boolean | undefined;
    timeoutMs?: number | undefined;
  }): Promise<KiCadBoardState> {
    const params: Record<string, unknown> = {};
    if (options?.boardPath !== undefined) params["boardPath"] = options.boardPath;
    if (options?.includeNets !== undefined) params["includeNets"] = options.includeNets;
    return this.call<KiCadBoardState>("kicad.getBoardState", params, options?.timeoutMs);
  }

  public syncFootprints(
    footprints: KiCadFootprintSyncItem[],
    options?: {
      boardPath?: string | undefined;
      removeMissing?: boolean | undefined;
      timeoutMs?: number | undefined;
    },
  ): Promise<KiCadSyncResult> {
    const params: Record<string, unknown> = { footprints };
    if (options?.boardPath !== undefined) params["boardPath"] = options.boardPath;
    if (options?.removeMissing !== undefined) params["removeMissing"] = options.removeMissing;
    return this.call<KiCadSyncResult>("kicad.syncFootprints", params, options?.timeoutMs);
  }

  public runDrc(options?: {
    boardPath?: string | undefined;
    refillZones?: boolean | undefined;
    timeoutMs?: number | undefined;
  }): Promise<KiCadDrcResult> {
    const params: Record<string, unknown> = {};
    if (options?.boardPath !== undefined) params["boardPath"] = options.boardPath;
    if (options?.refillZones !== undefined) params["refillZones"] = options.refillZones;
    return this.call<KiCadDrcResult>("kicad.runDrc", params, options?.timeoutMs);
  }

  public exportGerbers(
    outputDir: string,
    options?: {
      boardPath?: string | undefined;
      layers?: string[] | undefined;
      includeDrill?: boolean | undefined;
      timeoutMs?: number | undefined;
    },
  ): Promise<KiCadGerberExportResult> {
    const params: Record<string, unknown> = { outputDir };
    if (options?.boardPath !== undefined) params["boardPath"] = options.boardPath;
    if (options?.layers !== undefined) params["layers"] = options.layers;
    if (options?.includeDrill !== undefined) params["includeDrill"] = options.includeDrill;
    return this.call<KiCadGerberExportResult>("kicad.exportGerbers", params, options?.timeoutMs);
  }
}

// ── MATLAB Bridge ──

export interface MatlabEvalResult {
  stdout: string;
  stderr?: string;
  variables?: Record<string, unknown>;
  elapsedMs?: number;
}

export interface MatlabTestResult {
  passed: number;
  failed: number;
  incomplete: number;
  total: number;
  durationSec?: number;
  details?: Array<{ name: string; passed: boolean; message?: string }>;
}

export interface MatlabWorkspaceVarResult {
  name: string;
  exists: boolean;
  matlabClass?: string;
  size?: number[];
  value?: unknown;
}

export interface MatlabCheckCodeIssue {
  line: number;
  column?: number;
  id?: string;
  severity: "warning" | "error";
  message: string;
}

export interface MatlabCheckCodeResult {
  issueCount: number;
  issues: MatlabCheckCodeIssue[];
}

export class MatlabBridge extends BaseDccCadBridge {
  public evalScript(
    code: string,
    options?: { captureOutput?: boolean | undefined; timeoutMs?: number | undefined },
  ): Promise<MatlabEvalResult> {
    return this.call<MatlabEvalResult>(
      "matlab.evalScript",
      {
        code,
        captureOutput: options?.captureOutput ?? true,
      },
      options?.timeoutMs,
    );
  }

  public runTests(
    selector?:
      | string
      | {
          path?: string | undefined;
          tag?: string | undefined;
          suite?: string | undefined;
        },
    timeoutMs?: number,
  ): Promise<MatlabTestResult> {
    const params: Record<string, unknown> =
      typeof selector === "string" ? { selector } : selector ? { ...selector } : {};
    return this.call<MatlabTestResult>("matlab.runTests", params, timeoutMs);
  }

  public getWorkspaceVar(name: string, timeoutMs?: number): Promise<MatlabWorkspaceVarResult> {
    return this.call<MatlabWorkspaceVarResult>("matlab.getWorkspaceVar", { name }, timeoutMs);
  }

  public checkCode(
    fileOrCode: string,
    options?: { isFile?: boolean | undefined; timeoutMs?: number | undefined },
  ): Promise<MatlabCheckCodeResult> {
    return this.call<MatlabCheckCodeResult>(
      "matlab.checkCode",
      {
        target: fileOrCode,
        isFile: options?.isFile ?? false,
      },
      options?.timeoutMs,
    );
  }
}
