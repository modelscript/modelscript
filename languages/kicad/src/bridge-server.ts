// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Local KiCad Plugin Bridge HTTP Server.
 *
 * Exposes a zero-external-dependency `node:http` JSON/Python bridge server for
 * KiCad's `pcbnew.ActionPlugin` and local hardware workflows:
 * - `GET /health`
 * - `GET /api/plugin.py`
 * - `POST /api/diff-card`
 * - `POST /api/synthesize`
 * - `POST /api/autoplace`
 * - `POST /api/autoroute`
 * - `POST /api/check`
 * - `POST /api/apply`
 */

import {
  DEFAULT_DESIGN_RULES,
  runDRC,
  type AutoplaceOptions,
  type DRCPad,
  type PCBLayout,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { synthesizeBoardFromPrompt, type BoardSynthesisRequest } from "./hardware-synthesizer.js";
import { autoplaceKiCadBoard } from "./layout/autoplace-board.js";
import { autorouteKiCadBoard, type AutorouteBoardOptions } from "./layout/autoroute-board.js";
import { lintKiCadBoard } from "./lints/index.js";
import {
  KiCadLocalProjectManager,
  computeKiCadDiffCard,
  generateKiCadActionPluginPy,
  type KiCadLocalCheckDiagnostic,
  type KiCadLocalChecksResult,
} from "./local-sync.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { KiCadBoard } from "./types.js";

const BRIDGE_VERSION = "1.0.0";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface KiCadBridgeServerOptions {
  host?: string | undefined;
  port?: number | undefined;
  projectDir?: string | undefined;
  token?: string | undefined;
  maxBodyBytes?: number | undefined;
}

export interface KiCadBridgeServerHandle {
  server: http.Server;
  start(): Promise<{ url: string; port: number }>;
  stop(): Promise<void>;
}

class HttpRequestError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeTokenEquals(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function isAuthorized(req: http.IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string") {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) {
    return false;
  }
  return constantTimeTokenEquals(match[1], token);
}

function applyCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown, closeConnection = false): void {
  if (res.headersSent || res.writableEnded) return;
  applyCorsHeaders(res);
  const body = JSON.stringify(payload);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  };
  if (closeConnection) {
    headers["Connection"] = "close";
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function sendText(res: http.ServerResponse, statusCode: number, contentType: string, body: string): void {
  if (res.headersSent || res.writableEnded) return;
  applyCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        fail(new HttpRequestError(413, `Request body exceeds maximum size of ${maxBodyBytes} bytes.`));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        reject(new HttpRequestError(400, "Request body must be a JSON object."));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(new HttpRequestError(400, "Invalid JSON request body."));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new HttpRequestError(400, "JSON request body must be an object."));
        return;
      }
      resolve(parsed);
    });

    req.on("error", (err) => {
      fail(err);
    });
  });
}

function runDirectBoardChecks(board: KiCadBoard): KiCadLocalChecksResult {
  const layout: PCBLayout = kicadBoardToPcbLayout(board);
  const traces: RenderTrace[] = layout.traces.map((t) => ({
    points: [
      { x: t.start[0], y: t.start[1] },
      { x: t.end[0], y: t.end[1] },
    ],
    width: t.width,
    layer: t.layer,
    netId: t.net,
    selected: false,
  }));

  for (const arc of layout.arcs ?? []) {
    traces.push({
      points: [
        { x: arc.start[0], y: arc.start[1] },
        { x: arc.mid[0], y: arc.mid[1] },
        { x: arc.end[0], y: arc.end[1] },
      ],
      width: arc.width,
      layer: arc.layer,
      netId: arc.net,
      selected: false,
    });
  }

  const compPinsByRef = new Map(layout.netlist.components.map((c) => [c.name, c.pins]));
  const padIdxByComp = new Map<string, number>();

  const pads: DRCPad[] = layout.pads.map((p) => {
    const compIdx = padIdxByComp.get(p.component) ?? 0;
    padIdxByComp.set(p.component, compIdx + 1);
    const pinLabel = compPinsByRef.get(p.component)?.[compIdx] ?? String(compIdx + 1);
    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${pinLabel}`,
      selected: false,
      ...(p.layers !== undefined ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
    };
  });

  const vias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill / 2 + v.annularRing,
    drillRadius: v.drill / 2,
    netId: v.net,
    selected: false,
  }));

  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const outlineHoles: Point2D[][] | undefined = layout.outline?.holes?.map((h) => h.map(([x, y]) => ({ x, y })));
  const expectedNets = new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));

  const drc = runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules: DEFAULT_DESIGN_RULES,
    expectedNets,
    ...(outlineHoles !== undefined ? { outlineHoles } : {}),
  });
  const boardLints = lintKiCadBoard(board);

  const diagnostics: KiCadLocalCheckDiagnostic[] = [];
  for (const v of drc.violations) {
    diagnostics.push({
      source: "drc",
      code: v.rule,
      severity: v.severity,
      message: v.message,
      position: v.position,
      affectedObjects: v.affectedObjects,
    });
  }
  for (const d of boardLints) {
    diagnostics.push({
      source: "lint",
      code: d.code,
      severity: d.severity,
      message: d.message,
    });
  }

  return {
    engine: "modelscript-builtin",
    drcErrors: diagnostics.filter((d) => d.severity === "error").length,
    warnings: diagnostics.filter((d) => d.severity === "warning").length,
    diagnostics,
  };
}

function buildSynthesizeRequest(body: Record<string, unknown>): BoardSynthesisRequest {
  const prompt = body["prompt"];
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new HttpRequestError(400, "'prompt' must be a non-empty string.");
  }

  const req: BoardSynthesisRequest = { prompt };

  const datasheetTexts = body["datasheetTexts"];
  if (datasheetTexts !== undefined) {
    if (!Array.isArray(datasheetTexts) || datasheetTexts.some((item) => typeof item !== "string")) {
      throw new HttpRequestError(400, "'datasheetTexts' must be an array of strings.");
    }
    req.datasheetTexts = datasheetTexts;
  }

  const boardName = body["boardName"];
  if (boardName !== undefined) {
    if (typeof boardName !== "string") {
      throw new HttpRequestError(400, "'boardName' must be a string.");
    }
    req.boardName = boardName;
  }

  const includeEnclosure = body["includeEnclosure"];
  if (includeEnclosure !== undefined) {
    if (typeof includeEnclosure !== "boolean") {
      throw new HttpRequestError(400, "'includeEnclosure' must be a boolean.");
    }
    req.includeEnclosure = includeEnclosure;
  }

  const includeQuote = body["includeQuote"];
  if (includeQuote !== undefined) {
    if (typeof includeQuote !== "boolean") {
      throw new HttpRequestError(400, "'includeQuote' must be a boolean.");
    }
    req.includeQuote = includeQuote;
  }

  const seed = body["seed"];
  if (seed !== undefined) {
    if (typeof seed !== "number" || !Number.isFinite(seed)) {
      throw new HttpRequestError(400, "'seed' must be a finite number.");
    }
    req.seed = seed;
  }

  return req;
}

/**
 * Creates a zero-dependency local HTTP bridge server exposing KiCad diff-card,
 * synthesis, autoplace, autoroute, DRC/lint check, apply, and Python ActionPlugin
 * endpoints.
 */
export function createKiCadBridgeServer(options?: KiCadBridgeServerOptions): KiCadBridgeServerHandle {
  const host = options?.host ?? DEFAULT_HOST;
  const configuredPort = options?.port ?? DEFAULT_PORT;
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const configuredToken = typeof options?.token === "string" && options.token.length > 0 ? options.token : undefined;
  const defaultProjectDir =
    typeof options?.projectDir === "string" && options.projectDir.trim().length > 0 ? options.projectDir : undefined;

  let activePort = configuredPort;
  let activeUrl = `http://${formatHostForUrl(host)}:${configuredPort}`;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname: string;
    try {
      const parsed = new URL(req.url ?? "/", activeUrl);
      pathname = parsed.pathname;
    } catch {
      sendJson(res, 400, { error: "Malformed request URL." });
      return;
    }

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok", version: BRIDGE_VERSION });
      return;
    }

    if (configuredToken !== undefined && (pathname === "/api" || pathname.startsWith("/api/"))) {
      if (!isAuthorized(req, configuredToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
    }

    try {
      if (method === "GET" && pathname === "/api/plugin.py") {
        const reqHost =
          typeof req.headers.host === "string" && req.headers.host.trim().length > 0
            ? req.headers.host.trim()
            : undefined;
        const serverUrl = reqHost ? `http://${reqHost}` : activeUrl;
        const script = generateKiCadActionPluginPy({ serverUrl });
        sendText(res, 200, "text/x-python; charset=utf-8", script);
        return;
      }

      if (method === "POST" && pathname === "/api/diff-card") {
        const body = await readJsonBody(req, maxBodyBytes);
        const beforeSexpr = body["beforeSexpr"];
        const afterSexpr = body["afterSexpr"];
        if (typeof beforeSexpr !== "string" || typeof afterSexpr !== "string") {
          throw new HttpRequestError(400, "'beforeSexpr' and 'afterSexpr' must be strings.");
        }
        const includeDrc = body["includeDrc"];
        if (includeDrc !== undefined && typeof includeDrc !== "boolean") {
          throw new HttpRequestError(400, "'includeDrc' must be a boolean.");
        }
        const card = computeKiCadDiffCard(
          beforeSexpr,
          afterSexpr,
          includeDrc !== undefined ? { includeDrc } : undefined,
        );
        sendJson(res, 200, card);
        return;
      }

      if (method === "POST" && pathname === "/api/synthesize") {
        const body = await readJsonBody(req, maxBodyBytes);
        const synthReq = buildSynthesizeRequest(body);
        const result = await synthesizeBoardFromPrompt(synthReq);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/autoplace") {
        const body = await readJsonBody(req, maxBodyBytes);
        const kicadSexpr = body["kicadSexpr"];
        if (typeof kicadSexpr !== "string") {
          throw new HttpRequestError(400, "'kicadSexpr' must be a string.");
        }
        const rawOptions = body["options"];
        if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
          throw new HttpRequestError(400, "'options' must be an object.");
        }
        const result = autoplaceKiCadBoard(kicadSexpr, rawOptions as AutoplaceOptions | undefined);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/autoroute") {
        const body = await readJsonBody(req, maxBodyBytes);
        const kicadSexpr = body["kicadSexpr"];
        if (typeof kicadSexpr !== "string") {
          throw new HttpRequestError(400, "'kicadSexpr' must be a string.");
        }
        const rawOptions = body["options"];
        if (rawOptions !== undefined && !isPlainObject(rawOptions)) {
          throw new HttpRequestError(400, "'options' must be an object.");
        }
        const result = autorouteKiCadBoard(kicadSexpr, rawOptions as AutorouteBoardOptions | undefined);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/check") {
        const body = await readJsonBody(req, maxBodyBytes);
        const kicadSexpr = body["kicadSexpr"];
        if (kicadSexpr !== undefined && typeof kicadSexpr !== "string") {
          throw new HttpRequestError(400, "'kicadSexpr' must be a string.");
        }

        if (typeof kicadSexpr === "string") {
          const board = parseKiCadBoard(kicadSexpr);
          const result = runDirectBoardChecks(board);
          sendJson(res, 200, result);
          return;
        }

        const bodyProjectDir = body["projectDir"];
        if (bodyProjectDir !== undefined && typeof bodyProjectDir !== "string") {
          throw new HttpRequestError(400, "'projectDir' must be a string.");
        }
        const resolvedProjectDir =
          typeof bodyProjectDir === "string" && bodyProjectDir.trim().length > 0 ? bodyProjectDir : defaultProjectDir;
        if (!resolvedProjectDir) {
          throw new HttpRequestError(400, "Either 'kicadSexpr' or 'projectDir' must be provided.");
        }

        const manager = new KiCadLocalProjectManager({ projectDir: resolvedProjectDir });
        manager.openProject();
        const result = await manager.runLocalChecks();
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/apply") {
        const body = await readJsonBody(req, maxBodyBytes);
        const proposedPcbSexpr = body["proposedPcbSexpr"];
        if (typeof proposedPcbSexpr !== "string") {
          throw new HttpRequestError(400, "'proposedPcbSexpr' must be a string.");
        }
        const bodyProjectDir = body["projectDir"];
        if (bodyProjectDir !== undefined && typeof bodyProjectDir !== "string") {
          throw new HttpRequestError(400, "'projectDir' must be a string.");
        }
        const resolvedProjectDir =
          typeof bodyProjectDir === "string" && bodyProjectDir.trim().length > 0 ? bodyProjectDir : defaultProjectDir;
        if (!resolvedProjectDir) {
          throw new HttpRequestError(400, "'projectDir' is required.");
        }

        const manager = new KiCadLocalProjectManager({ projectDir: resolvedProjectDir });
        manager.openProject();
        const result = manager.applyDiffCard(proposedPcbSexpr);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: err.message }, err.statusCode === 413);
        return;
      }
      console.error("[kicad-bridge] Unhandled request error:", err);
      sendJson(res, 500, { error: "Internal server error" });
    }
  }

  return {
    server,
    start(): Promise<{ url: string; port: number }> {
      if (server.listening) {
        return Promise.resolve({ url: activeUrl, port: activePort });
      }
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          reject(err);
        };
        server.once("error", onError);
        server.listen(configuredPort, host, () => {
          server.removeListener("error", onError);
          const addr = server.address() as AddressInfo | null;
          activePort = addr ? addr.port : configuredPort;
          activeUrl = `http://${formatHostForUrl(host)}:${activePort}`;
          resolve({ url: activeUrl, port: activePort });
        });
      });
    },
    stop(): Promise<void> {
      if (!server.listening) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}
