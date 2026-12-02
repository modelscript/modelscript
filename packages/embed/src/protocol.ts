// SPDX-License-Identifier: AGPL-3.0-or-later

/** Supported language dialects across ModelScript polyglot ecosystem */
export type EmbedDialect =
  | "modelica"
  | "sysml2"
  | "step"
  | "scad"
  | "pscad"
  | "olga"
  | "csv"
  | "owl2"
  | "gensys"
  | "simpack"
  | "spice"
  | "fmu"
  | "ssp"
  | "cfd"
  | "fea"
  | "simulink"
  | "urdf"
  | "plcopen"
  | "opendss"
  | "mermaid"
  | (string & {});

/** Visual artifact presentation mode */
export type EmbedViewMode = "diagram" | "cad" | "plot" | "code" | "simulation" | "3d" | "split-columns" | "split-rows";

/** Wheel / Scroll zoom interaction policy for embedded viewers */
export type ZoomInterceptionMode = "ctrl-wheel" | "always" | "click-to-interact";

/** Targeted model element anchor for deep linking and visual focus */
export interface ModelElementAnchor {
  /** Identifier of the target node, component instance, or net (e.g. "R1", "motor.stator") */
  elementId: string;
  /** Highlighting categorization */
  kind?: "component" | "connection" | "line" | "cad-node" | undefined;
  /** Optional source code line number (1-indexed) */
  line?: number | undefined;
  /** Optional source code column (1-indexed) */
  column?: number | undefined;
}

/** Universal payload serialized into the URL hash (#m=...) */
export interface UniversalEmbedPayload {
  v: number;
  lang: EmbedDialect;
  code: string;
  title?: string | undefined;
  view?: EmbedViewMode | undefined;
  anchor?: ModelElementAnchor | undefined;
  zoomMode?: ZoomInterceptionMode | undefined;
  params?: Record<string, number> | undefined;
  sim?:
    | {
        stopTime?: number | undefined;
        stepSize?: number | undefined;
        tolerance?: number | undefined;
      }
    | undefined;
  camera?:
    | {
        position?: [number, number, number] | undefined;
        target?: [number, number, number] | undefined;
      }
    | undefined;
  dependencies?: Record<string, string> | undefined;
  /** Indicates if this payload is part of a multi-file package */
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
  snippetId?: string | undefined;
  embedToken?: string | undefined;
}

/** RPC namespace identifier for postMessage validation */
export const EMBED_RPC_NAMESPACE = "modelscript-embed" as const;

/** Current host <-> embed RPC protocol version */
export const EMBED_PROTOCOL_VERSION = 1 as const;

/** Messages sent from Host -> Embed Iframe */
export type HostToEmbedMessage =
  | { type: "SET_CODE"; code: string }
  | { type: "SET_VIEW"; view: EmbedViewMode }
  | { type: "SET_THEME"; theme: "dark" | "light" | "auto" }
  | { type: "SET_ANCHOR"; anchor: ModelElementAnchor }
  | { type: "SET_ZOOM_MODE"; zoomMode: ZoomInterceptionMode }
  | { type: "SET_PARAM"; name: string; value: string | number | boolean }
  | { type: "SET_PARAMETERS"; params: Record<string, string | number | boolean> }
  | { type: "TRIGGER_SIMULATE"; options?: { stopTime?: number; stepSize?: number } }
  | { type: "REQUEST_EXPORT_SVG" };

/** Messages sent from Embed Iframe -> Host */
export type EmbedToHostMessage =
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      protocolVersion?: number;
      type: "EMBED_READY";
      capabilities: string[];
    }
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      type: "EMBED_LOADED";
      source?: "snippet" | "hash" | "query" | "artifact" | "default";
      title?: string | undefined;
      dialect?: EmbedDialect | undefined;
    }
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      type: "EMBED_ERROR";
      code?: string | undefined;
      message: string;
      recoverable?: boolean | undefined;
    }
  | { namespace?: typeof EMBED_RPC_NAMESPACE; type: "CODE_CHANGED"; code: string }
  | { namespace?: typeof EMBED_RPC_NAMESPACE; type: "PROJECT_FILES_CHANGED"; fileName: string; content: string }
  | { namespace?: typeof EMBED_RPC_NAMESPACE; type: "ANCHOR_CLICKED"; anchor: ModelElementAnchor }
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      type: "SIMULATION_STATUS";
      status: "running" | "completed" | "error";
      error?: string;
    }
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      type: "SIMULATION_RESULTS";
      variables?: string[];
      data?: unknown;
      results?: unknown;
    }
  | { namespace?: typeof EMBED_RPC_NAMESPACE; type: "EXPORTED_SVG"; svg: string }
  | { namespace?: typeof EMBED_RPC_NAMESPACE; type: "RESIZE"; height: number }
  | {
      namespace?: typeof EMBED_RPC_NAMESPACE;
      type: "OPEN_TARGET_REQUESTED";
      target: "modelscript" | "ide";
      url: string;
    };
