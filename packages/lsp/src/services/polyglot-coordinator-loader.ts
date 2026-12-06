// SPDX-License-Identifier: AGPL-3.0-or-later

type ProviderPackageKey = "cfd" | "fea" | "ifc" | "scad" | "step" | "urdf" | "cad" | "simulate";

export interface PolyglotProviderFileHint {
  uri?: string | undefined;
  fileName?: string | undefined;
  content?: string | undefined;
}

const packageLoadCache = new Map<ProviderPackageKey, Promise<Record<string, unknown>>>();

const PACKAGE_IMPORTERS: Record<ProviderPackageKey, () => Promise<Record<string, unknown>>> = {
  cfd: () => import("@modelscript/cfd") as Promise<Record<string, unknown>>,
  fea: () => import("@modelscript/fea") as Promise<Record<string, unknown>>,
  ifc: () => import("@modelscript/ifc") as Promise<Record<string, unknown>>,
  scad: () => import("@modelscript/scad") as Promise<Record<string, unknown>>,
  step: () => import("@modelscript/step") as Promise<Record<string, unknown>>,
  urdf: () => import("@modelscript/urdf") as Promise<Record<string, unknown>>,
  cad: () => import("@modelscript/cad") as Promise<Record<string, unknown>>,
  simulate: () => import("@modelscript/simulate") as Promise<Record<string, unknown>>,
};

function loadPackageCached(key: ProviderPackageKey): Promise<Record<string, unknown>> {
  let cached = packageLoadCache.get(key);
  if (!cached) {
    cached = PACKAGE_IMPORTERS[key]().catch(() => ({}));
    packageLoadCache.set(key, cached);
  }
  return cached;
}

const OPENFOAM_DICT_RE =
  /(?:^|[\\/])(blockMeshDict|controlDict|fvSchemes|fvSolution|transportProperties|turbulenceProperties)(?:$|\?|#)/i;
const MESH_SOURCE_LINE_RE = /@mesh_source:\s*([^\s"'`]+)/gi;

function detectNeededProviderPackages(files: ReadonlyArray<PolyglotProviderFileHint>): Set<ProviderPackageKey> {
  const needed = new Set<ProviderPackageKey>();
  let hasModelica = false;

  const classifyRef = (ref: string) => {
    const clean = ref.split(/[?#]/)[0]?.toLowerCase() ?? "";
    if (!clean) return;
    if (clean.endsWith(".mo")) {
      hasModelica = true;
    } else if (clean.endsWith(".cfd") || OPENFOAM_DICT_RE.test(clean)) {
      needed.add("cfd");
    } else if (clean.endsWith(".inp") || clean.endsWith(".nas") || clean.endsWith(".bdf")) {
      needed.add("fea");
    } else if (clean.endsWith(".scad")) {
      needed.add("scad");
    } else if (clean.endsWith(".step") || clean.endsWith(".stp")) {
      needed.add("step");
    } else if (clean.endsWith(".ifc") || clean.endsWith(".ifcspf")) {
      needed.add("ifc");
    } else if (clean.endsWith(".urdf")) {
      needed.add("urdf");
    }
  };

  for (const f of files) {
    if (f.uri) classifyRef(f.uri);
    if (f.fileName) classifyRef(f.fileName);
    if (f.content && f.content.includes("@mesh_source:")) {
      MESH_SOURCE_LINE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = MESH_SOURCE_LINE_RE.exec(f.content)) !== null) {
        if (m[1]) classifyRef(m[1]);
      }
    }
  }

  if (hasModelica && needed.size > 0) {
    needed.add("cfd");
  }
  if (needed.has("scad") || needed.has("step") || needed.has("urdf") || needed.has("ifc")) {
    needed.add("cad");
  }
  if (needed.has("cfd") || needed.has("fea")) {
    needed.add("simulate");
  }

  return needed;
}

/**
 * Lazily loads optional polyglot domain providers (CFD, FEA, SCAD, STEP, URDF, CAD, Simulate)
 * used by `@modelscript/runtime`'s `createPolyglotCoordinator`.
 * When `files` is supplied, only packages needed for the detected domain files/directives are imported.
 */
export async function loadPolyglotCoordinatorProviders(
  files?: ReadonlyArray<PolyglotProviderFileHint>,
): Promise<Record<string, unknown>> {
  const keys: ProviderPackageKey[] = files
    ? Array.from(detectNeededProviderPackages(files))
    : ["cfd", "fea", "ifc", "scad", "step", "urdf", "cad", "simulate"];

  if (keys.length === 0) {
    return {};
  }

  const loadedEntries = await Promise.all(keys.map(async (k) => [k, await loadPackageCached(k)] as const));
  const byKey = new Map<ProviderPackageKey, Record<string, unknown>>(loadedEntries);

  const providers: Record<string, unknown> = {};
  const cfd = byKey.get("cfd");
  const fea = byKey.get("fea");
  const ifc = byKey.get("ifc");
  const scad = byKey.get("scad");
  const step = byKey.get("step");
  const urdf = byKey.get("urdf");
  const cad = byKey.get("cad");
  const sim = byKey.get("simulate");

  if (cfd) {
    providers["OpenFoamDialect"] = cfd["OpenFoamDialect"];
    providers["evaluateCfdExpression"] = cfd["evaluateCfdExpression"];
  }
  if (fea) {
    providers["InpDialect"] = fea["InpDialect"];
  }
  if (scad) {
    providers["evaluateScad"] = scad["evaluateScad"];
  }
  if (step) {
    providers["scanStepEntities"] = step["scanStepEntities"];
  }
  if (ifc) {
    providers["indexIfcDocument"] = ifc["indexIfcDocument"];
    providers["verifyIfcBuildingCodes"] = ifc["verifyIfcBuildingCodes"];
  }
  if (urdf) {
    providers["parseUrdf"] = urdf["parseUrdf"];
  }
  if (cad) {
    providers["computeMeshVolumeAndArea"] = cad["computeMeshVolumeAndArea"];
    providers["ToleranceStackVerifier"] = cad["ToleranceStackVerifier"];
    providers["SolidKind"] = cad["SolidKind"];
  }
  if (sim) {
    providers["LbmVoxelizer"] = sim["LbmVoxelizer"];
    providers["WebGPULbmRunner"] = sim["WebGPULbmRunner"];
    providers["FeaSolver"] = sim["FeaSolver"];
    providers["Tet4Mesher"] = sim["Tet4Mesher"];
    providers["MeshQualityAnalyzer"] = sim["MeshQualityAnalyzer"];
  }
  return providers;
}
