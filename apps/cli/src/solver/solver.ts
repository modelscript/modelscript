// SPDX-License-Identifier: AGPL-3.0-or-later

import semver from "semver";

export interface PackageReleaseMetadata {
  version: string;
  isYanked?: boolean | undefined;
  yankReason?: string | null | undefined;
  isDeprecated?: boolean | undefined;
  deprecationReason?: string | null | undefined;
}

export interface PackageManifest {
  name: string;
  version: string;
  dependencies?: Record<string, string> | undefined;
  peerDependencies?: Record<string, string> | undefined;
  isYanked?: boolean | undefined;
  yankReason?: string | null | undefined;
  isDeprecated?: boolean | undefined;
  deprecationReason?: string | null | undefined;
}

export interface DependencyRequirement {
  name: string;
  range: string;
  source?: string | undefined; // e.g. "package.json", "package.mo uses(...)"
}

export interface PackageVersionProvider {
  getVersions(packageName: string): Promise<string[]>;
  getManifest(packageName: string, version: string): Promise<PackageManifest | null>;
  getReleases?(packageName: string): Promise<PackageReleaseMetadata[]>;
}

export interface ResolutionResult {
  success: boolean;
  packages: Record<
    string,
    {
      version: string;
      dependencies: Record<string, string>;
    }
  >;
  order: string[]; // Topological installation order
  deprecated?: Record<string, { version: string; reason: string }> | undefined;
  yanked?: Record<string, { version: string; reason: string }> | undefined;
  error?: string | undefined;
}

export interface SolveOptions {
  allowYanked?: boolean | undefined;
}

/**
 * Deterministic PubGrub / backtracking SemVer solver for ModelScript packages.
 * Resolves diamond dependencies across polyglot project manifests (`package.json`)
 * and Modelica `package.mo` `annotation(uses(...))` directives.
 */
export class DependencySolver {
  readonly #provider: PackageVersionProvider;
  readonly #packumentCache = new Map<string, string[]>();
  readonly #manifestCache = new Map<string, PackageManifest | null>();
  readonly #releasesCache = new Map<string, PackageReleaseMetadata[]>();

  constructor(provider: PackageVersionProvider) {
    this.#provider = provider;
  }

  /**
   * Normalizes Modelica `uses(Lib(version="4.0.0"))` requirement string to semver range.
   */
  static normalizeModelicaVersion(reqVer: string): string {
    const trimmed = reqVer.trim();
    if (semver.valid(trimmed)) {
      // In Modelica semantics, uses(Modelica(version="4.0.0")) means compatible with 4.x
      return `^${trimmed}`;
    }
    if (semver.validRange(trimmed)) {
      return trimmed;
    }
    return `^${trimmed}`;
  }

  /**
   * Solve all transitive dependencies starting from the root requirements.
   */
  async solve(rootRequirements: DependencyRequirement[], options?: SolveOptions): Promise<ResolutionResult> {
    let selected = new Map<string, string>(); // pkg -> chosen version
    // Track dependencies introduced by each selected package version: sourcePkg -> Map<depPkg, depRange>
    let outgoingDeps = new Map<string, Map<string, string>>();

    // Initial root requirements
    const rootConstraints = new Map<string, { range: string; source: string }[]>();
    for (const req of rootRequirements) {
      if (!rootConstraints.has(req.name)) {
        rootConstraints.set(req.name, []);
      }
      rootConstraints.get(req.name)!.push({ range: req.range, source: req.source || "root" });
    }

    const MAX_STATES = 1000;
    let states = 0;
    let limitExceeded = false;
    let lastConflictError: string | undefined;

    const getActivePackagesAndPrune = (): string[] => {
      const active: string[] = [];
      const visited = new Set<string>();
      const bfsQueue: string[] = [];

      for (const rootPkg of rootConstraints.keys()) {
        if (!visited.has(rootPkg)) {
          visited.add(rootPkg);
          bfsQueue.push(rootPkg);
        }
      }

      while (bfsQueue.length > 0) {
        const pkg = bfsQueue.shift()!;
        active.push(pkg);
        const deps = outgoingDeps.get(pkg);
        if (deps) {
          for (const depName of deps.keys()) {
            if (!visited.has(depName)) {
              visited.add(depName);
              bfsQueue.push(depName);
            }
          }
        }
      }

      // Prune orphaned packages that are no longer reachable from rootRequirements
      for (const pkg of Array.from(selected.keys())) {
        if (!visited.has(pkg)) {
          selected.delete(pkg);
        }
      }
      for (const pkg of Array.from(outgoingDeps.keys())) {
        if (!visited.has(pkg)) {
          outgoingDeps.delete(pkg);
        }
      }

      return active;
    };

    const getActiveConstraints = (pkgName: string): { range: string; source: string }[] => {
      const activeConstraints: { range: string; source: string }[] = [];
      const rootList = rootConstraints.get(pkgName);
      if (rootList) {
        activeConstraints.push(...rootList);
      }

      for (const [sourcePkg, depMap] of outgoingDeps.entries()) {
        const depRange = depMap.get(pkgName);
        if (depRange !== undefined) {
          const sourceVer = selected.get(sourcePkg);
          activeConstraints.push({
            range: depRange,
            source: sourceVer ? `${sourcePkg}@${sourceVer}` : sourcePkg,
          });
        }
      }

      return activeConstraints;
    };

    const isVersionPinned = (ver: string, activeConstraints: { range: string; source: string }[]): boolean =>
      activeConstraints.some((c) => {
        const trimmed = c.range.trim();
        const cleaned = semver.clean(trimmed);
        return semver.valid(trimmed) === ver || cleaned === ver;
      });

    const isSelectedValid = async (
      pkgName: string,
      chosenVer: string,
      activeConstraints: { range: string; source: string }[],
    ): Promise<boolean> => {
      if (!outgoingDeps.has(pkgName)) {
        return false;
      }
      if (!activeConstraints.every((req) => semver.satisfies(chosenVer, req.range || "*", { loose: true }))) {
        return false;
      }
      if (!options?.allowYanked && this.#provider.getReleases) {
        const releases = await this.#fetchReleases(pkgName);
        const isYanked = releases.some((r) => r.version === chosenVer && r.isYanked);
        if (isYanked && !isVersionPinned(chosenVer, activeConstraints)) {
          return false;
        }
      }
      return true;
    };

    const backtrack = async (): Promise<boolean> => {
      states++;
      if (states > MAX_STATES) {
        limitExceeded = true;
        return false;
      }

      const activePackages = getActivePackagesAndPrune();

      // Pick the first active package that is not selected, has no recorded outgoing deps,
      // or whose currently selected version no longer satisfies its active constraints.
      let targetPkg: string | undefined;
      let targetConstraints: { range: string; source: string }[] = [];

      for (const pkgName of activePackages) {
        const activeConstraints = getActiveConstraints(pkgName);
        const currentVer = selected.get(pkgName);
        if (currentVer === undefined || !(await isSelectedValid(pkgName, currentVer, activeConstraints))) {
          targetPkg = pkgName;
          targetConstraints = activeConstraints;
          break;
        }
      }

      // All active packages are selected and satisfy all constraints
      if (targetPkg === undefined) {
        return true;
      }

      const candidateVersions = await this.#fetchSortedVersions(targetPkg);
      if (candidateVersions.length === 0) {
        lastConflictError = `Could not find any published versions for package '${targetPkg}'.`;
        return false;
      }

      // Filter versions satisfying ALL active constraints for this package
      let matchingVersions = candidateVersions.filter((v) =>
        targetConstraints.every((req) => semver.satisfies(v, req.range || "*", { loose: true })),
      );

      // Yanked filtering: exclude yanked candidate versions unless explicitly pinned or allowed
      if (!options?.allowYanked && this.#provider.getReleases) {
        const releases = await this.#fetchReleases(targetPkg);
        const yankedSet = new Set(releases.filter((r) => r.isYanked).map((r) => r.version));
        if (yankedSet.size > 0) {
          matchingVersions = matchingVersions.filter((v) => {
            if (!yankedSet.has(v)) return true;
            // Allow yanked version only if explicitly pinned by an exact constraint (e.g. "1.0.0" or "=1.0.0")
            return isVersionPinned(v, targetConstraints);
          });
        }
      }

      if (matchingVersions.length === 0) {
        const conflictReasons = targetConstraints.map((r) => `requires '${r.range}' (from ${r.source})`).join(" but ");
        lastConflictError = `Version conflict for '${targetPkg}': ${conflictReasons}. Available versions: ${candidateVersions.slice(0, 5).join(", ")}${candidateVersions.length > 5 ? "..." : ""}.`;
        return false;
      }

      // Snapshot current state before branching
      const savedSelected = new Map(selected);
      const savedOutgoing = new Map<string, Map<string, string>>();
      for (const [k, v] of outgoingDeps.entries()) {
        savedOutgoing.set(k, new Map(v));
      }

      for (const chosenVersion of matchingVersions) {
        if (limitExceeded) {
          break;
        }

        selected.set(targetPkg, chosenVersion);

        const manifest = await this.#fetchManifest(targetPkg, chosenVersion);
        const newDepMap = new Map<string, string>();
        if (manifest && manifest.dependencies) {
          for (const [depName, depRange] of Object.entries(manifest.dependencies)) {
            newDepMap.set(depName, depRange);
          }
        }
        outgoingDeps.set(targetPkg, newDepMap);

        if (await backtrack()) {
          return true;
        }

        // Restore snapshot on backtrack
        selected = new Map(savedSelected);
        outgoingDeps = new Map<string, Map<string, string>>();
        for (const [k, v] of savedOutgoing.entries()) {
          outgoingDeps.set(k, new Map(v));
        }
      }

      return false;
    };

    const solved = await backtrack();
    if (!solved) {
      return {
        success: false,
        packages: {},
        order: [],
        error: limitExceeded
          ? "Dependency resolution exceeded maximum iteration limit (circular dependency or infinite loop)."
          : lastConflictError || "Unable to resolve dependency constraints.",
      };
    }

    // Build DAG and topological order
    const packageMap: Record<string, { version: string; dependencies: Record<string, string> }> = {};
    for (const [pkg, ver] of selected.entries()) {
      const manifest = await this.#fetchManifest(pkg, ver);
      packageMap[pkg] = {
        version: ver,
        dependencies: manifest?.dependencies || {},
      };
    }

    const deprecatedMap: Record<string, { version: string; reason: string }> = {};
    const yankedMap: Record<string, { version: string; reason: string }> = {};

    for (const [pkg, ver] of selected.entries()) {
      const manifest = await this.#fetchManifest(pkg, ver);
      const releases = await this.#fetchReleases(pkg);
      const rel = releases.find((r) => r.version === ver);
      const isDep = Boolean(manifest?.isDeprecated || rel?.isDeprecated);
      const isYk = Boolean(manifest?.isYanked || rel?.isYanked);
      if (isDep) {
        deprecatedMap[pkg] = {
          version: ver,
          reason:
            manifest?.deprecationReason || rel?.deprecationReason || "This version has been deprecated by the author.",
        };
      }
      if (isYk) {
        yankedMap[pkg] = {
          version: ver,
          reason: manifest?.yankReason || rel?.yankReason || "This release has been yanked by the maintainer.",
        };
      }
    }

    const topologicalOrder = this.#computeTopologicalOrder(packageMap);

    return {
      success: true,
      packages: packageMap,
      order: topologicalOrder,
      ...(Object.keys(deprecatedMap).length > 0 ? { deprecated: deprecatedMap } : {}),
      ...(Object.keys(yankedMap).length > 0 ? { yanked: yankedMap } : {}),
    };
  }

  async #fetchReleases(pkgName: string): Promise<PackageReleaseMetadata[]> {
    if (this.#releasesCache.has(pkgName)) {
      return this.#releasesCache.get(pkgName)!;
    }
    const releases = this.#provider.getReleases ? await this.#provider.getReleases(pkgName) : [];
    this.#releasesCache.set(pkgName, releases);
    return releases;
  }

  async #fetchSortedVersions(pkgName: string): Promise<string[]> {
    if (this.#packumentCache.has(pkgName)) {
      return this.#packumentCache.get(pkgName)!;
    }
    const versions = await this.#provider.getVersions(pkgName);
    const sorted = versions.filter((v) => semver.valid(v) !== null).sort((a, b) => semver.rcompare(a, b));
    this.#packumentCache.set(pkgName, sorted);
    return sorted;
  }

  async #fetchManifest(pkgName: string, version: string): Promise<PackageManifest | null> {
    const key = `${pkgName}@${version}`;
    if (this.#manifestCache.has(key)) {
      return this.#manifestCache.get(key)!;
    }
    const manifest = await this.#provider.getManifest(pkgName, version);
    this.#manifestCache.set(key, manifest);
    return manifest;
  }

  #computeTopologicalOrder(
    packageMap: Record<string, { version: string; dependencies: Record<string, string> }>,
  ): string[] {
    const order: string[] = [];
    const visited = new Set<string>();
    const temp = new Set<string>();

    const visit = (node: string) => {
      if (temp.has(node)) return; // Break circular cycles cleanly
      if (visited.has(node)) return;

      temp.add(node);
      const deps = packageMap[node]?.dependencies || {};
      for (const dep of Object.keys(deps)) {
        if (packageMap[dep]) {
          visit(dep);
        }
      }
      temp.delete(node);
      visited.add(node);
      order.push(node);
    };

    for (const pkg of Object.keys(packageMap)) {
      if (!visited.has(pkg)) {
        visit(pkg);
      }
    }

    return order;
  }
}
