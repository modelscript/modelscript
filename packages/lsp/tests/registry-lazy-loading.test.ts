// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_LOADABLE_CLUSTERS,
  AMBIGUOUS_EXTENSION_CLUSTERS,
  AMBIGUOUS_SHARED_EXTENSIONS,
  CORE_EXTENSIONS,
  CORE_LANGUAGE_IDS,
  type CorePluginsOptions,
  DOMAIN_CLUSTER_EXTENSIONS,
  DOMAIN_CLUSTER_LANGUAGE_IDS,
  ensureLazyLanguagePluginLoaded,
  HERITAGE_EXTENSIONS,
  HERITAGE_LANGUAGE_IDS,
  type LazyClusterLoaders,
  type LoadablePluginCluster,
  registerCoreLanguagePlugins,
  resetLazyPluginLoaderStateForTest,
  resolveLazyPluginCluster,
  resolveLazyPluginClusters,
  setLazyClusterLoadersForTest,
} from "../src/registry/core-plugins.js";
import {
  DEFAULT_LANGUAGE_MATURITY,
  globalLanguageRegistry,
  mapPackageTierToMaturity,
} from "../src/registry/LanguageRegistry.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";

function createTestOptions(): CorePluginsOptions {
  return {
    workspaceManager: new WorkspaceManager(),
  };
}

function createCountingLoaders(): {
  counts: Record<LoadablePluginCluster, number>;
  loaders: LazyClusterLoaders;
} {
  const counts: Record<LoadablePluginCluster, number> = {
    heritage: 0,
    pscad: 0,
    psse: 0,
    "power-electronics": 0,
    "fluid-process-nuclear": 0,
    "multibody-robotics": 0,
    "aerospace-controls": 0,
    "cad-continuum": 0,
    "bio-chem-medical": 0,
    "systems-scientific": 0,
    humanities: 0,
  };
  const loaders = Object.fromEntries(
    ALL_LOADABLE_CLUSTERS.map((cluster) => [
      cluster,
      async () => {
        counts[cluster] += 1;
      },
    ]),
  ) as LazyClusterLoaders;
  return { counts, loaders };
}

describe("LSP registry cluster lazy-loading", () => {
  afterEach(() => {
    setLazyClusterLoadersForTest(null);
    resetLazyPluginLoaderStateForTest();
  });

  it("registers all 9 core language plugins eagerly without triggering any lazy cluster", async () => {
    const options = createTestOptions();
    registerCoreLanguagePlugins(options);

    for (const id of CORE_LANGUAGE_IDS) {
      assert.ok(globalLanguageRegistry.getPluginById(id), `Expected core plugin '${id}' to be eagerly registered`);
    }

    const { counts, loaders } = createCountingLoaders();
    setLazyClusterLoadersForTest(loaders);

    for (const id of CORE_LANGUAGE_IDS) {
      await ensureLazyLanguagePluginLoaded(id, options);
    }
    for (const ext of CORE_EXTENSIONS) {
      await ensureLazyLanguagePluginLoaded(ext, options);
    }
    await ensureLazyLanguagePluginLoaded("file:///workspace/Pendulum.mo", options);

    for (const cluster of ALL_LOADABLE_CLUSTERS) {
      assert.equal(counts[cluster], 0, `Core languages must never trigger '${cluster}' loader`);
    }
  });

  it("classifies core, heritage, all 7 domain clusters, compound extensions, ambiguous extensions, and __all__ accurately", () => {
    assert.equal(HERITAGE_LANGUAGE_IDS.size, 96, "Expected all 96 heritage language IDs in routing table");

    const totalDomainLanguages = Object.values(DOMAIN_CLUSTER_LANGUAGE_IDS).reduce((sum, set) => sum + set.size, 0);
    assert.equal(
      totalDomainLanguages,
      148,
      "Expected all 148 non-core domain language IDs across the 10 domain clusters",
    );

    // Ensure no language ID is duplicated across clusters
    const seenIds = new Set<string>(CORE_LANGUAGE_IDS);
    for (const id of HERITAGE_LANGUAGE_IDS) {
      assert.equal(seenIds.has(id), false, `Duplicate language ID '${id}' in heritage`);
      seenIds.add(id);
    }
    for (const [cluster, ids] of Object.entries(DOMAIN_CLUSTER_LANGUAGE_IDS)) {
      for (const id of ids) {
        assert.equal(seenIds.has(id), false, `Duplicate language ID '${id}' in '${cluster}'`);
        seenIds.add(id);
      }
    }

    // Core IDs, extensions, and URIs
    assert.equal(resolveLazyPluginCluster("modelica"), "core");
    assert.equal(resolveLazyPluginCluster("SysML2"), "core");
    assert.equal(resolveLazyPluginCluster(".mo"), "core");
    assert.equal(resolveLazyPluginCluster("file:///models/Arm.step"), "core");

    // Heritage IDs, extensions, and URIs
    assert.equal(resolveLazyPluginCluster("vhdl"), "heritage");
    assert.equal(resolveLazyPluginCluster("ACSL"), "heritage");
    assert.equal(resolveLazyPluginCluster("cplex-lp"), "heritage");
    assert.equal(resolveLazyPluginCluster("asn1"), "heritage");
    assert.equal(resolveLazyPluginCluster(".vhd"), "heritage");
    assert.equal(resolveLazyPluginCluster(".gms"), "heritage");
    assert.equal(resolveLazyPluginCluster(".stl"), "heritage");
    assert.equal(resolveLazyPluginCluster("file:///hdl/alu.vhdl"), "heritage");

    // Per-cluster domain IDs, extensions, and URIs
    assert.equal(resolveLazyPluginCluster("psse"), "psse");
    assert.equal(resolveLazyPluginCluster("pscad"), "pscad");
    assert.equal(resolveLazyPluginCluster(".raw"), "psse");
    assert.equal(resolveLazyPluginCluster("file:///grid/case14.raw"), "psse");
    assert.equal(resolveLazyPluginCluster("file:///grid/case.pscx"), "pscad");
    assert.equal(resolveLazyPluginCluster("file:///telecom/net.fiber.geojson"), "power-electronics");

    assert.equal(resolveLazyPluginCluster("epanet"), "fluid-process-nuclear");
    assert.equal(resolveLazyPluginCluster("olga"), "fluid-process-nuclear");
    assert.equal(resolveLazyPluginCluster(".genkey"), "fluid-process-nuclear");
    assert.equal(resolveLazyPluginCluster("file:///hydro/aquifer.dis6"), "fluid-process-nuclear");

    assert.equal(resolveLazyPluginCluster("adams"), "multibody-robotics");
    assert.equal(resolveLazyPluginCluster("urdf"), "multibody-robotics");
    assert.equal(resolveLazyPluginCluster(".adm"), "multibody-robotics");
    assert.equal(resolveLazyPluginCluster("file:///robots/arm.urdf"), "multibody-robotics");

    assert.equal(resolveLazyPluginCluster("simulink"), "aerospace-controls");
    assert.equal(resolveLazyPluginCluster("ccsds"), "aerospace-controls");
    assert.equal(resolveLazyPluginCluster(".slx"), "aerospace-controls");
    assert.equal(resolveLazyPluginCluster("file:///orbit/ephemeris.oem"), "aerospace-controls");

    assert.equal(resolveLazyPluginCluster("fea"), "cad-continuum");
    assert.equal(resolveLazyPluginCluster("usd"), "cad-continuum");
    assert.equal(resolveLazyPluginCluster(".su2"), "cad-continuum");
    assert.equal(resolveLazyPluginCluster("file:///cad/part.3mf"), "cad-continuum");

    assert.equal(resolveLazyPluginCluster("sbml"), "bio-chem-medical");
    assert.equal(resolveLazyPluginCluster("dicom-rt"), "bio-chem-medical");
    assert.equal(resolveLazyPluginCluster(".cellml"), "bio-chem-medical");
    assert.equal(resolveLazyPluginCluster("file:///med/plan.rtplan.json"), "bio-chem-medical");

    assert.equal(resolveLazyPluginCluster("ampl"), "systems-scientific");
    assert.equal(resolveLazyPluginCluster("fortran"), "systems-scientific");
    assert.equal(resolveLazyPluginCluster(".reqif"), "systems-scientific");
    assert.equal(resolveLazyPluginCluster("file:///sec/ssp.oscal.json"), "systems-scientific");

    assert.equal(resolveLazyPluginCluster("tei"), "humanities");
    assert.equal(resolveLazyPluginCluster("cidoc-crm"), "humanities");
    assert.equal(resolveLazyPluginCluster(".conllu"), "humanities");
    assert.equal(resolveLazyPluginCluster("file:///editions/folio1.iiif.json"), "humanities");

    // Ambiguous extensions shared across clusters
    for (const ext of AMBIGUOUS_SHARED_EXTENSIONS) {
      assert.equal(resolveLazyPluginCluster(ext), "all", `Expected '${ext}' to route to 'all'`);
      assert.deepEqual(
        resolveLazyPluginClusters(ext),
        AMBIGUOUS_EXTENSION_CLUSTERS[ext],
        `Expected '${ext}' to resolve to its exact matching clusters`,
      );
      assert.equal(
        HERITAGE_EXTENSIONS.has(ext),
        false,
        `Ambiguous extension '${ext}' must not be listed as heritage-only`,
      );
      for (const [cluster, exts] of Object.entries(DOMAIN_CLUSTER_EXTENSIONS)) {
        assert.equal(exts.has(ext), false, `Ambiguous extension '${ext}' must not be listed in '${cluster}'`);
      }
    }

    // Explicit __all__
    assert.equal(resolveLazyPluginCluster("__all__"), "all");
    assert.deepEqual(resolveLazyPluginClusters("__all__"), ALL_LOADABLE_CLUSTERS);
  });

  it("isolates cluster loading when opening a single domain file (e.g. .raw loads only psse, .pscx loads only pscad)", async () => {
    const options = createTestOptions();
    const { counts, loaders } = createCountingLoaders();
    setLazyClusterLoadersForTest(loaders);

    await ensureLazyLanguagePluginLoaded("file:///grid/case14.raw", options);
    await ensureLazyLanguagePluginLoaded("pscad", options);
    await ensureLazyLanguagePluginLoaded(".dss", options);

    assert.equal(counts.psse, 1, "psse loader should be called once and memoized");
    assert.equal(counts.pscad, 1, "pscad loader should be called once and memoized");
    assert.equal(counts["power-electronics"], 1, "power-electronics loader should be called once and memoized");
    for (const cluster of ALL_LOADABLE_CLUSTERS) {
      if (cluster !== "psse" && cluster !== "pscad" && cluster !== "power-electronics") {
        assert.equal(counts[cluster], 0, `Opening power/grid files must not load '${cluster}'`);
      }
    }
  });

  it("loads only the matching subset of clusters for ambiguous shared extensions", async () => {
    const options = createTestOptions();
    const { counts, loaders } = createCountingLoaders();
    setLazyClusterLoadersForTest(loaders);

    await ensureLazyLanguagePluginLoaded("file:///case/deck.sim", options);
    assert.equal(counts.heritage, 1);
    assert.equal(counts["multibody-robotics"], 1);
    assert.equal(counts["power-electronics"], 0);
    assert.equal(counts["bio-chem-medical"], 0);
    assert.equal(counts["fluid-process-nuclear"], 0);

    resetLazyPluginLoaderStateForTest();
    const { counts: inpCounts, loaders: inpLoaders } = createCountingLoaders();
    setLazyClusterLoadersForTest(inpLoaders);

    await ensureLazyLanguagePluginLoaded("file:///models/network.inp", options);
    assert.equal(inpCounts["cad-continuum"], 1);
    assert.equal(inpCounts["fluid-process-nuclear"], 1);
    assert.equal(inpCounts["multibody-robotics"], 1);
    assert.equal(inpCounts.heritage, 0);
    assert.equal(inpCounts["power-electronics"], 0);
    assert.equal(inpCounts.psse, 0);
    assert.equal(inpCounts.pscad, 0);
    assert.equal(inpCounts["bio-chem-medical"], 0);
  });

  it("loads all 10 clusters when requested with __all__", async () => {
    const options = createTestOptions();
    const { counts, loaders } = createCountingLoaders();
    setLazyClusterLoadersForTest(loaders);

    await ensureLazyLanguagePluginLoaded("__all__", options);

    for (const cluster of ALL_LOADABLE_CLUSTERS) {
      assert.equal(counts[cluster], 1, `Expected '__all__' to load '${cluster}' exactly once`);
    }
  });

  it("loads real psse cluster on demand without registering unrelated power-electronics, bio-chem-medical, or heritage plugins", async () => {
    const options = createTestOptions();
    registerCoreLanguagePlugins(options);

    assert.equal(globalLanguageRegistry.getPluginById("psse"), undefined);
    assert.equal(globalLanguageRegistry.getPluginById("pscad"), undefined);
    assert.equal(globalLanguageRegistry.getPluginById("sbml"), undefined);
    assert.equal(globalLanguageRegistry.getPluginById("vhdl"), undefined);

    await ensureLazyLanguagePluginLoaded("file:///grid/case14.raw", options);

    // PSSE plugin is now registered
    assert.ok(globalLanguageRegistry.getPluginById("psse"), "Expected psse plugin to be registered");

    // Other clusters must STILL be unloaded
    assert.equal(globalLanguageRegistry.getPluginById("pscad"), undefined, "standalone 'pscad' must stay unloaded");
    assert.equal(
      globalLanguageRegistry.getPluginById("cgmes"),
      undefined,
      "power-electronics 'cgmes' must stay unloaded",
    );
    assert.equal(globalLanguageRegistry.getPluginById("sbml"), undefined, "bio-chem-medical 'sbml' must stay unloaded");
    assert.equal(globalLanguageRegistry.getPluginById("adams"), undefined, "multibody 'adams' must stay unloaded");
    assert.equal(globalLanguageRegistry.getPluginById("vhdl"), undefined, "heritage 'vhdl' must stay unloaded");
  });

  it("loads real heritage-plugins.js on demand without registering unrelated domain clusters", async () => {
    const options = createTestOptions();
    registerCoreLanguagePlugins(options);

    assert.equal(globalLanguageRegistry.getPluginById("vhdl"), undefined);
    assert.equal(globalLanguageRegistry.getPluginById("sbml"), undefined);

    await ensureLazyLanguagePluginLoaded("vhdl", options);

    for (const id of HERITAGE_LANGUAGE_IDS) {
      assert.ok(globalLanguageRegistry.getPluginById(id), `Expected heritage plugin '${id}' to be registered`);
    }

    assert.equal(globalLanguageRegistry.getPluginById("sbml"), undefined, "bio-chem-medical 'sbml' must stay unloaded");
    assert.equal(globalLanguageRegistry.getPluginById("adams"), undefined, "multibody 'adams' must stay unloaded");
  });

  it("maps every registered language ID and extension across all clusters accurately without misses", async () => {
    for (const existing of globalLanguageRegistry.getAllPlugins()) {
      await globalLanguageRegistry.unregister(existing.id);
    }
    resetLazyPluginLoaderStateForTest();
    const options = createTestOptions();
    registerCoreLanguagePlugins(options);

    const actualClusterByPlugin = new Map<string, "core" | LoadablePluginCluster>();
    const extensionsByPlugin = new Map<string, string[]>();
    for (const p of globalLanguageRegistry.getAllPlugins()) {
      actualClusterByPlugin.set(p.id.toLowerCase(), "core");
      extensionsByPlugin.set(p.id.toLowerCase(), p.extensions);
    }

    const clusterRepresentative: Record<LoadablePluginCluster, string> = {
      heritage: "vhdl",
      pscad: "pscad",
      psse: "psse",
      "power-electronics": "cgmes",
      "fluid-process-nuclear": "epanet",
      "multibody-robotics": "adams",
      "aerospace-controls": "simulink",
      "cad-continuum": "fea",
      "bio-chem-medical": "sbml",
      "systems-scientific": "ampl",
      humanities: "tei",
    };

    for (const cluster of ALL_LOADABLE_CLUSTERS) {
      const before = new Set(globalLanguageRegistry.getAllPlugins().map((p) => p.id.toLowerCase()));
      await ensureLazyLanguagePluginLoaded(clusterRepresentative[cluster], options);
      for (const p of globalLanguageRegistry.getAllPlugins()) {
        const id = p.id.toLowerCase();
        if (!before.has(id)) {
          actualClusterByPlugin.set(id, cluster);
          extensionsByPlugin.set(id, p.extensions);
        }
      }
    }

    for (const [id, actualCluster] of actualClusterByPlugin.entries()) {
      const resolvedId = resolveLazyPluginClusters(id);
      if (actualCluster === "core") {
        assert.deepEqual(resolvedId, [], `Core language '${id}' should resolve to []`);
      } else {
        assert.deepEqual(
          resolvedId,
          [actualCluster],
          `Lazy language '${id}' should resolve exclusively to ['${actualCluster}']`,
        );
        for (const ext of extensionsByPlugin.get(id) ?? []) {
          const resolvedExt = resolveLazyPluginClusters(`file:///embed_1/Model${ext}`);
          assert.ok(
            resolvedExt.includes(actualCluster),
            `Extension '${ext}' of '${id}' (${actualCluster}) resolved to [${resolvedExt.join(", ")}]`,
          );
          assert.ok(
            resolvedExt.length < ALL_LOADABLE_CLUSTERS.length,
            `Extension '${ext}' of '${id}' (${actualCluster}) should not fall back to ALL_LOADABLE_CLUSTERS`,
          );
        }
      }
    }
  });

  it("aligns DEFAULT_LANGUAGE_MATURITY with languages/*/package.json#modelscript.tier", () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const languagesDir = path.resolve(__dirname, "../../../languages");
    const entries = fs.readdirSync(languagesDir, { withFileTypes: true });
    let checked = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(languagesDir, entry.name, "package.json");
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { modelscript?: { tier?: unknown } };
      const expected = mapPackageTierToMaturity(pkg.modelscript?.tier);
      const langId = entry.name.toLowerCase();
      assert.equal(
        DEFAULT_LANGUAGE_MATURITY[langId],
        expected,
        `DEFAULT_LANGUAGE_MATURITY['${langId}'] must match package.json#modelscript.tier (${String(pkg.modelscript?.tier)} -> ${expected})`,
      );
      checked++;
    }

    assert.ok(checked >= 170, `Expected at least 170 workspace language packages, checked ${checked}`);
    assert.equal(DEFAULT_LANGUAGE_MATURITY["sysml"], DEFAULT_LANGUAGE_MATURITY["sysml2"]);
  });
});
