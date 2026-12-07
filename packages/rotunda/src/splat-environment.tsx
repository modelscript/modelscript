// SPDX-License-Identifier: AGPL-3.0-or-later

import { useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import * as THREE from "three";
import { getEnvironmentSceneBackdrop, SceneBackdropAndHdriSync } from "./environments.js";
import { createRadialContactShadowTexture } from "./procedural-pbr.js";
import {
  ROTUNDA_ENVIRONMENTS,
  type RotundaEnvironmentId,
  type RotundaEnvironmentRenderMode,
  type RotundaEnvironmentSplatConfig,
  type RotundaSplatEnvironmentMap,
  type RotundaSplatLoadStatus,
} from "./types.js";

const NOOP_SPLAT_RAYCAST: THREE.Object3D["raycast"] = () => {};

/** Storage key used to persist Rotunda Spark 3DGS render mode & custom splat overrides across reloads. */
export const ROTUNDA_SPLAT_PREFS_STORAGE_KEY = "modelscript.rotunda.splatPrefs.v1";

/** Persisted user preferences for Rotunda 3D Gaussian Splat environments. */
export interface RotundaPersistedSplatPrefs {
  environmentRenderMode: RotundaEnvironmentRenderMode;
  customSplatEnvironments: Partial<Record<RotundaEnvironmentId, RotundaEnvironmentSplatConfig>>;
}

function resolveDefaultStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage access
  }
  return null;
}

function isFiniteTriple(val: unknown): val is readonly [number, number, number] {
  return (
    Array.isArray(val) &&
    val.length === 3 &&
    typeof val[0] === "number" &&
    Number.isFinite(val[0]) &&
    typeof val[1] === "number" &&
    Number.isFinite(val[1]) &&
    typeof val[2] === "number" &&
    Number.isFinite(val[2])
  );
}

/**
 * Loads persisted Spark 3DGS preferences from `localStorage` (or an injected storage backend).
 * SSR-safe, validates URLs, and silently returns `null` on missing or malformed payloads.
 */
export function loadPersistedSplatPreferences(
  storage?: Pick<Storage, "getItem"> | null,
): RotundaPersistedSplatPrefs | null {
  const store = storage === undefined ? resolveDefaultStorage() : storage;
  if (!store) return null;
  try {
    const raw = store.getItem(ROTUNDA_SPLAT_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    const mode: RotundaEnvironmentRenderMode = parsed["environmentRenderMode"] === "splat" ? "splat" : "procedural";
    const validEnvIds = new Set<RotundaEnvironmentId>(ROTUNDA_ENVIRONMENTS.map((e) => e.id));
    const customMap: Partial<Record<RotundaEnvironmentId, RotundaEnvironmentSplatConfig>> = {};
    const rawCustoms = parsed["customSplatEnvironments"];

    if (rawCustoms && typeof rawCustoms === "object" && !Array.isArray(rawCustoms)) {
      for (const [envKey, entry] of Object.entries(rawCustoms as Record<string, unknown>)) {
        if (!validEnvIds.has(envKey as RotundaEnvironmentId) || !entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec["url"] !== "string" || !isSupportedSplatUrl(rec["url"])) continue;
        if (rec["url"].trim().toLowerCase().startsWith("blob:")) continue;
        const cfg: RotundaEnvironmentSplatConfig = { url: rec["url"].trim() };
        if (isFiniteTriple(rec["position"]))
          cfg.position = [rec["position"][0], rec["position"][1], rec["position"][2]];
        if (isFiniteTriple(rec["rotation"]))
          cfg.rotation = [rec["rotation"][0], rec["rotation"][1], rec["rotation"][2]];
        if (typeof rec["scale"] === "number" && Number.isFinite(rec["scale"])) {
          cfg.scale = rec["scale"];
        } else if (isFiniteTriple(rec["scale"])) {
          cfg.scale = [rec["scale"][0], rec["scale"][1], rec["scale"][2]];
        }
        if (typeof rec["enableLod"] === "boolean") cfg.enableLod = rec["enableLod"];
        if (typeof rec["lodScale"] === "number" && Number.isFinite(rec["lodScale"])) cfg.lodScale = rec["lodScale"];
        if (typeof rec["floorShadowOpacity"] === "number" && Number.isFinite(rec["floorShadowOpacity"])) {
          cfg.floorShadowOpacity = rec["floorShadowOpacity"];
        }
        customMap[envKey as RotundaEnvironmentId] = cfg;
      }
    }

    return {
      environmentRenderMode: mode,
      customSplatEnvironments: customMap,
    };
  } catch {
    return null;
  }
}

/**
 * Saves Spark 3DGS render mode & custom splat overrides to `localStorage` (filtering out ephemeral `blob:` URLs).
 */
export function savePersistedSplatPreferences(
  prefs: RotundaPersistedSplatPrefs,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const store = storage === undefined ? resolveDefaultStorage() : storage;
  if (!store) return;
  try {
    const persistableCustoms: Partial<Record<RotundaEnvironmentId, RotundaEnvironmentSplatConfig>> = {};
    for (const [envKey, cfg] of Object.entries(prefs.customSplatEnvironments) as Array<
      [RotundaEnvironmentId, RotundaEnvironmentSplatConfig | undefined]
    >) {
      if (!cfg || !isSupportedSplatUrl(cfg.url)) continue;
      if (cfg.url.trim().toLowerCase().startsWith("blob:")) continue;
      persistableCustoms[envKey] = cfg;
    }
    store.setItem(
      ROTUNDA_SPLAT_PREFS_STORAGE_KEY,
      JSON.stringify({
        environmentRenderMode: prefs.environmentRenderMode,
        customSplatEnvironments: persistableCustoms,
      }),
    );
  } catch {
    // Ignore quota or storage security errors
  }
}

/** Fully normalized 3D Gaussian Splat configuration consumed by `SparkSplatEnvironment`. */
export interface ResolvedSplatEnvironmentConfig {
  url: string;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  enableLod: boolean;
  lodScale: number;
  floorShadowOpacity: number;
}

export interface SpaceAnchorVisualSceneLike {
  visualScene?:
    | {
        kind: string;
        url: string;
        position?: [number, number, number] | undefined;
        rotation?: [number, number, number] | undefined;
        scale?: number | [number, number, number] | undefined;
      }
    | undefined;
}

/**
 * Hydrates a `RotundaEnvironmentSplatConfig` directly from a Space's `space.anchor.json`
 * `visualScene` when `kind === "splat"`, so Rotunda and MuJoCo physics share one anchor.
 */
export function spaceAnchorToRotundaSplatConfig(
  anchor: SpaceAnchorVisualSceneLike | null | undefined,
  resolveVaultUrl?: (vaultUrl: string) => string,
): RotundaEnvironmentSplatConfig | null {
  const vs = anchor?.visualScene;
  if (!vs || vs.kind !== "splat" || typeof vs.url !== "string" || !vs.url.trim()) {
    return null;
  }
  const rawUrl = vs.url.trim();
  const resolvedUrl = rawUrl.toLowerCase().startsWith("vault://")
    ? resolveVaultUrl
      ? resolveVaultUrl(rawUrl)
      : `/${rawUrl.slice("vault://".length).replace(/^\/+/, "")}`
    : rawUrl;
  if (!isSupportedSplatUrl(resolvedUrl)) {
    return null;
  }
  return {
    url: resolvedUrl,
    ...(vs.position ? { position: [...vs.position] as [number, number, number] } : {}),
    ...(vs.rotation ? { rotation: [...vs.rotation] as [number, number, number] } : {}),
    ...(vs.scale !== undefined
      ? {
          scale: Array.isArray(vs.scale) ? ([...vs.scale] as [number, number, number]) : vs.scale,
        }
      : {}),
  };
}

/**
 * Validates that a splat asset URL uses a safe, supported scheme or relative path.
 * Allows `https://`, `http://`, `/`, `./`, `../`, `blob:`, and `data:`, while rejecting
 * empty strings and unsafe schemes such as `javascript:` or `vbscript:`.
 */
export function isSupportedSplatUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:")) {
    return false;
  }
  return (
    lower.startsWith("https://") ||
    lower.startsWith("http://") ||
    lower.startsWith("blob:") ||
    lower.startsWith("data:") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  );
}

function normalizeSplatConfig(raw: RotundaEnvironmentSplatConfig | string): ResolvedSplatEnvironmentConfig | null {
  const cfg: RotundaEnvironmentSplatConfig = typeof raw === "string" ? { url: raw } : raw;
  const trimmedUrl = cfg.url.trim();
  if (!isSupportedSplatUrl(trimmedUrl)) {
    return null;
  }

  const pos = cfg.position;
  const rot = cfg.rotation;
  const rawScale = cfg.scale;
  const scale: [number, number, number] =
    typeof rawScale === "number"
      ? [rawScale, rawScale, rawScale]
      : rawScale
        ? [rawScale[0], rawScale[1], rawScale[2]]
        : [1, 1, 1];

  return {
    url: trimmedUrl,
    position: pos ? [pos[0], pos[1], pos[2]] : [0, 0, 0],
    rotation: rot ? [rot[0], rot[1], rot[2]] : [0, 0, 0],
    scale,
    enableLod: cfg.enableLod ?? true,
    lodScale: cfg.lodScale ?? 1.0,
    floorShadowOpacity: cfg.floorShadowOpacity ?? 0.32,
  };
}

/**
 * Resolves the active 3D Gaussian Splat backdrop config for the current environment and render mode.
 * Returns `null` when `renderMode !== "splat"`, when `environment === "passthrough"`, or when no valid URL is configured.
 *
 * Precedence: `customSplats[env]` > `hostSplats[env]` > `ROTUNDA_ENVIRONMENTS[env].defaultSplat`.
 */
export function resolveActiveSplatConfig(
  environment: RotundaEnvironmentId,
  renderMode: RotundaEnvironmentRenderMode,
  customSplats?: Partial<Record<RotundaEnvironmentId, RotundaEnvironmentSplatConfig>>,
  hostSplats?: RotundaSplatEnvironmentMap,
): ResolvedSplatEnvironmentConfig | null {
  if (environment === "passthrough" || renderMode !== "splat") {
    return null;
  }

  const envMeta = ROTUNDA_ENVIRONMENTS.find((entry) => entry.id === environment);
  const candidates: Array<RotundaEnvironmentSplatConfig | string | undefined> = [
    customSplats?.[environment],
    hostSplats?.[environment],
    envMeta?.defaultSplat,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = normalizeSplatConfig(candidate);
    if (resolved) {
      return resolved;
    }
  }
  return null;
}

type SparkModule = typeof import("@sparkjsdev/spark");
let sparkModulePromise: Promise<SparkModule> | null = null;

/** Lazily loads `@sparkjsdev/spark` on demand so procedural mode and SSR/JSDOM tests never load WebGL2/WASM. */
function loadSparkModule(): Promise<SparkModule> {
  if (!sparkModulePromise) {
    sparkModulePromise = import("@sparkjsdev/spark").catch((err) => {
      sparkModulePromise = null;
      throw err;
    });
  }
  return sparkModulePromise;
}

export interface SparkSplatEnvironmentProps {
  environment: RotundaEnvironmentId;
  config: ResolvedSplatEnvironmentConfig;
  plinthCenter: [number, number, number];
  isInXr: boolean;
  splatLodBudget: number;
  fallback: ReactElement;
  onStatusChange?: ((status: RotundaSplatLoadStatus, error?: string | null) => void) | undefined;
}

/**
 * Renders a photorealistic 3D Gaussian Splat backdrop via `@sparkjsdev/spark` (`SparkRenderer` + `SplatMesh`),
 * with WebXR stereo LoD budgeting, matched procedural PMREM IBL reflections, contact shadow grounding,
 * and automatic fallback to the procedural environment while loading or on load failure.
 */
export function SparkSplatEnvironment({
  environment,
  config,
  plinthCenter,
  isInXr,
  splatLodBudget,
  fallback,
  onStatusChange,
}: SparkSplatEnvironmentProps): ReactElement {
  const { gl, scene } = useThree();
  const splatGroupRef = useRef<THREE.Group | null>(null);
  const sparkRendererRef = useRef<InstanceType<SparkModule["SparkRenderer"]> | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const [posX, posY, posZ] = config.position;
  const [rotX, rotY, rotZ] = config.rotation;
  const [scaleX, scaleY, scaleZ] = config.scale;
  const [plinthX, plinthY, plinthZ] = plinthCenter;

  const [status, setStatus] = useState<RotundaSplatLoadStatus>("loading");
  const [sparkReady, setSparkReady] = useState(false);
  const [splatEnvMap, setSplatEnvMap] = useState<THREE.Texture | null>(null);

  const backdrop = getEnvironmentSceneBackdrop(environment);
  const contactShadowTex = useMemo(
    () => createRadialContactShadowTexture(config.floorShadowOpacity, config.floorShadowOpacity * 0.45, 128),
    [config.floorShadowOpacity],
  );
  useEffect(() => {
    return () => {
      contactShadowTex.dispose();
    };
  }, [contactShadowTex]);

  // Mount and dispose SparkRenderer on the Three.js scene
  useEffect(() => {
    let cancelled = false;
    let rendererInstance: InstanceType<SparkModule["SparkRenderer"]> | null = null;

    loadSparkModule()
      .then(({ SparkRenderer }) => {
        if (cancelled) return;
        const spark = new SparkRenderer({
          renderer: gl,
          lodSplatCount: splatLodBudget,
          preUpdate: !isInXr,
        });
        spark.raycast = NOOP_SPLAT_RAYCAST;
        rendererInstance = spark;
        sparkRendererRef.current = spark;
        scene.add(spark);
        setSparkReady(true);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "Failed to initialize Spark 3DGS renderer.";
        setStatus("error");
        onStatusChangeRef.current?.("error", msg);
      });

    return () => {
      cancelled = true;
      setSparkReady(false);
      if (rendererInstance) {
        scene.remove(rendererInstance);
        rendererInstance.dispose();
        if (sparkRendererRef.current === rendererInstance) {
          sparkRendererRef.current = null;
        }
      }
    };
    // `splatLodBudget` and `isInXr` are updated in-place below without recreating SparkRenderer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gl, scene]);

  // Keep SparkRenderer LoD budget and XR preUpdate policy synchronized
  useEffect(() => {
    const spark = sparkRendererRef.current;
    if (!spark) return;
    spark.lodSplatCount = splatLodBudget;
    spark.preUpdate = !isInXr;
  }, [splatLodBudget, isInXr]);

  // Load and manage the active SplatMesh for the configured URL + transform
  useEffect(() => {
    if (!sparkReady) return;
    const group = splatGroupRef.current;
    if (!group) return;

    let cancelled = false;
    let splatInstance: InstanceType<SparkModule["SplatMesh"]> | null = null;

    setStatus("loading");
    setSplatEnvMap(null);
    onStatusChangeRef.current?.("loading", null);

    loadSparkModule()
      .then(async ({ SplatMesh }) => {
        if (cancelled) return;
        const splat = new SplatMesh({
          url: config.url,
          enableLod: config.enableLod,
          lodScale: config.lodScale,
          raycastable: false,
        });
        splat.raycast = NOOP_SPLAT_RAYCAST;
        splatInstance = splat;
        group.add(splat);

        await splat.initialized;
        if (cancelled) return;
        setStatus("ready");
        onStatusChangeRef.current?.("ready", null);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : `Failed to load splat asset '${config.url}'.`;
        setStatus("error");
        onStatusChangeRef.current?.("error", msg);
      });

    return () => {
      cancelled = true;
      if (splatInstance) {
        group.remove(splatInstance);
        splatInstance.dispose();
      }
    };
  }, [sparkReady, config.url, config.enableLod, config.lodScale]);

  const isReady = status === "ready";

  // Bake live PMREM cubemap reflections from the loaded Gaussian Splat environment
  useEffect(() => {
    if (!isReady || isInXr || gl.xr?.isPresenting) {
      setSplatEnvMap(null);
      return;
    }
    const spark = sparkRendererRef.current;
    if (!spark) return;

    let cancelled = false;
    const hideObjects: THREE.Object3D[] = [];
    const arenaObj = scene.getObjectByName("rotunda-mode-arena");
    if (arenaObj) hideObjects.push(arenaObj);
    const shadowObj = scene.getObjectByName("rotunda-splat-ground-shadow");
    if (shadowObj) hideObjects.push(shadowObj);

    spark
      .renderEnvMap({
        scene,
        worldCenter: new THREE.Vector3(plinthX, plinthY + 1.2, plinthZ),
        size: 256,
        hideObjects,
        update: true,
      })
      .then((envMap) => {
        if (cancelled) {
          envMap.dispose();
          return;
        }
        setSplatEnvMap(envMap);
      })
      .catch(() => {
        // Keep procedural HDRI IBL fallback if cubemap baking fails
      });

    return () => {
      cancelled = true;
    };
  }, [
    isReady,
    isInXr,
    gl,
    scene,
    config.url,
    plinthX,
    plinthY,
    plinthZ,
    posX,
    posY,
    posZ,
    rotX,
    rotY,
    rotZ,
    scaleX,
    scaleY,
    scaleZ,
  ]);

  useEffect(() => {
    if (!splatEnvMap) return;
    const prevEnv = scene.environment;
    scene.environment = splatEnvMap;
    return () => {
      if (scene.environment === splatEnvMap) {
        scene.environment = prevEnv;
      }
      splatEnvMap.dispose();
    };
  }, [scene, splatEnvMap]);

  return (
    <group name="rotunda-spark-environment">
      {/* Keep procedural environment active until the splat finishes streaming or when an error occurs */}
      {!isReady && fallback}

      {/* When splat is ready, supply matched IBL reflections, light rig, and floor contact shadow */}
      {isReady && (
        <>
          <SceneBackdropAndHdriSync
            environment={environment}
            background={backdrop.background}
            transparent={false}
            applyHdri={!splatEnvMap}
          />
          <hemisphereLight
            args={[backdrop.isLight ? "#f8fafc" : "#94a3b8", "#334155", backdrop.isLight ? 0.95 : 0.65]}
          />
          <directionalLight position={[12, 14, 6]} intensity={backdrop.isLight ? 1.35 : 0.95} color="#fff7ed" />
          <directionalLight position={[-10, 8, -8]} intensity={0.45} color="#dbeafe" />
          <mesh
            name="rotunda-splat-ground-shadow"
            position={[plinthCenter[0], 0.002, plinthCenter[2]]}
            rotation={[-Math.PI / 2, 0, 0]}
            renderOrder={1}
          >
            <circleGeometry args={[3.6, 48]} />
            <meshBasicMaterial
              map={contactShadowTex}
              transparent
              depthWrite={false}
              opacity={0.9}
              polygonOffset
              polygonOffsetFactor={-1}
            />
          </mesh>
        </>
      )}

      {/* Host group for SplatMesh; hidden until initialized so partial streams do not flash */}
      <group
        ref={splatGroupRef}
        name="rotunda-splat-root"
        visible={isReady}
        position={[posX, posY, posZ]}
        rotation={[rotX, rotY, rotZ]}
        scale={[scaleX, scaleY, scaleZ]}
      />
    </group>
  );
}
