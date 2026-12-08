// SPDX-License-Identifier: AGPL-3.0-or-later

import { validateOpenSim } from "@modelscript/opensim";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { registerBioChemMedicalPlugins } from "../src/registry/clusters/bio-chem-medical-plugins.js";
import { buildOpenSimCadComponents } from "../src/registry/clusters/opensim-3d-anatomy.js";
import { globalLanguageRegistry } from "../src/registry/LanguageRegistry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

function loadGeneratedOpensimCode(): string {
  const listJson = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json"), "utf8"),
  ) as Array<{ slug: string; filename?: string; code?: string }>;
  const opensimExample = listJson.find((entry) => entry.slug === "opensim");
  assert.ok(opensimExample?.code, "Generated opensim example must exist");
  return opensimExample.code;
}

describe("OpenSim landing-page model: real skeletal .glb, Z-Anatomy .glb, organs, muscles, and live gait", () => {
  it("validates generated landing-page OpenSim model with zero errors", () => {
    const code = loadGeneratedOpensimCode();
    const diags = validateOpenSim(code);
    const errors = diags.filter((d) => d.severity === 1);
    assert.deepEqual(
      errors.map((e) => `${e.code}: ${e.message}`),
      [],
      "OpenSim landing-page starter should have zero lint errors",
    );
  });

  it("emits official OpenSim skeletal .glb bones, muscle straps, and internal organs via modelscript/getCadComponents", async () => {
    registerBioChemMedicalPlugins();
    const opensimPlugin = globalLanguageRegistry.getPluginById("opensim");
    const cadHandler = opensimPlugin?.handlers?.["modelscript/getCadComponents"];
    assert.ok(cadHandler, "opensim plugin must register modelscript/getCadComponents");

    const code = loadGeneratedOpensimCode();
    const components = (await cadHandler({}, { uri: "file:///full_body_walking.osim", documentText: code })) as Array<{
      name: string;
      shapeType: string;
      cad: { uri: string; position: [number, number, number]; rotation: [number, number, number] };
      proceduralMesh?: {
        vertices: number[];
        indices: number[];
        normals: number[];
        vertexColors?: number[];
        color?: number[];
      };
      dynamicBindings?: Array<{ property: string; index?: number; variable: string }>;
    }>;

    // 12 real bone GLBs + 10 thoracic/abdominal organs + 4 muscle straps = 26 components
    assert.ok(components.length >= 26, `Expected >= 26 anatomy components, got ${components.length}`);
    const byName = new Map(components.map((c) => [c.name, c]));

    for (const bone of ["pelvis", "torso", "femur_r", "femur_l", "tibia_r", "foot_r", "humerus_r", "forearm_r"]) {
      const comp = byName.get(bone);
      assert.ok(comp, `Missing bone ${bone}`);
      assert.equal(comp.cad.uri, `/assets/anatomy/opensim/${bone}.glb`);
      assert.equal(comp.proceduralMesh, undefined, `${bone} should load official .glb rather than proceduralMesh`);
      assert.ok(comp.dynamicBindings && comp.dynamicBindings.length >= 6);
    }

    // Internal cardiopulmonary & abdominal organs + crimson muscles
    assert.ok(byName.get("Heart_FMA7088")?.dynamicBindings?.some((b) => b.variable === "Heart_FMA7088.scale"));
    assert.ok(byName.get("LeftLung_FMA7310")?.dynamicBindings?.some((b) => b.variable === "Lung_FMA7195.scale"));
    assert.ok((byName.get("rect_fem_r")?.proceduralMesh?.color?.[0] ?? 0) > 0.6);
  });

  it("supports offline procedural fallback and external Z-Anatomy/BodyParts3D <mesh_file> overrides", () => {
    const code = loadGeneratedOpensimCode();
    const procedural = buildOpenSimCadComponents(code, { useRealAnatomyGlbs: false });
    const pelvisProc = procedural.find((c) => c.name === "pelvis");
    assert.ok(pelvisProc?.proceduralMesh?.vertices.length);
    assert.ok(procedural.some((c) => c.name === "skull"));

    const customCode = code.replace(
      '<Body name="torso">',
      '<Body name="torso"><mesh_file>/assets/anatomy/z-anatomy/male.glb</mesh_file>',
    );
    const custom = buildOpenSimCadComponents(customCode);
    assert.equal(custom.find((c) => c.name === "torso")?.cad.uri, "/assets/anatomy/z-anatomy/male.glb");
  });

  it("has valid binary glTF (.glb) headers for staged OpenSim bones and Z-Anatomy écorché", (t) => {
    const pelvisGlb = resolve(repoRoot, "apps/docs/docs/public/assets/anatomy/opensim/pelvis.glb");
    const torsoGlb = resolve(repoRoot, "apps/docs/docs/public/assets/anatomy/opensim/torso.glb");
    const maleGlb = resolve(repoRoot, "apps/docs/docs/public/assets/anatomy/z-anatomy/male.glb");
    const anatomyRoot = resolve(repoRoot, "apps/docs/docs/public/assets/anatomy/opensim");
    if (!existsSync(anatomyRoot)) {
      t.skip(
        "Staged anatomy GLBs (apps/docs/docs/public/assets/anatomy/) are gitignored and not present in CI checkout",
      );
      return;
    }
    for (const p of [pelvisGlb, torsoGlb, maleGlb]) {
      assert.ok(existsSync(p), `Missing staged GLB: ${p}`);
      const buf = readFileSync(p);
      assert.equal(buf.toString("ascii", 0, 4), "glTF", `Invalid GLB magic header in ${p}`);
    }
  });

  it("simulates live walking gait + heart pumping & breathing trajectories via modelscript/simulate", async () => {
    registerBioChemMedicalPlugins();
    const opensimPlugin = globalLanguageRegistry.getPluginById("opensim");
    const simHandler = opensimPlugin?.handlers?.["modelscript/simulate"];
    assert.ok(simHandler, "opensim plugin must register modelscript/simulate");

    const code = loadGeneratedOpensimCode();
    const res = (await simHandler(
      { code, documentUri: "file:///full_body_walking.osim" },
      { uri: "file:///full_body_walking.osim", startTime: 0, stopTime: 3.0, interval: 0.05 },
    )) as { t: number[]; y: number[][]; states: string[] };

    assert.ok(res.t.length >= 50, `Expected >= 50 time steps, got ${res.t.length}`);
    const hipIdx = res.states.indexOf("femur_r.rot_x_deg");
    const heartScaleIdx = res.states.indexOf("Heart_FMA7088.scale");
    assert.ok(hipIdx >= 0 && heartScaleIdx >= 0);

    const hipAngles = res.y.map((r) => r[hipIdx]!);
    assert.ok(Math.max(...hipAngles) - Math.min(...hipAngles) > 15);

    const heartScales = res.y.map((r) => r[heartScaleIdx]!);
    assert.ok(Math.max(...heartScales) - Math.min(...heartScales) > 0.08);
  });
});
