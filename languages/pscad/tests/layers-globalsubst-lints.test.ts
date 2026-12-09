// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintPscx } from "../src/lints/index.js";
import { clearPscadSources, registerPscadSource } from "../src/model/workspace-registry.js";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { parsePscx } from "../src/parser/pscx-parser.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpusDir = process.env["PSCAD_CORPUS_DIR"] ?? path.resolve(here, "../../../.cache/pscad-corpus");

function findFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? findFiles(p) : /\.(pscx|pslx)$/i.test(e.name) ? [p] : [];
  });
}

describe("Track F: <layers>, <GlobalSubstitutions>, TLineDefn wiring & lint precision", () => {
  it("disables components on disabled <layers> and resolves <GlobalSubstitutions> into netlist", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="LayersAndSubst" version="5.0.0">
  <GlobalSubstitutions name="Default">
    <List classid="Sub">
      <Sub name="R_LOAD" value="10.0"/>
      <Sub name="V_GRID" value="115.0 [kV]"/>
    </List>
    <List classid="ValueSet">
      <ValueSet name="HighLoad">
        <param name="R_LOAD" value="42.5 [ohm]"/>
      </ValueSet>
    </List>
    <paramlist>
      <param name="Current" value="HighLoad"/>
    </paramlist>
  </GlobalSubstitutions>
  <layers>
    <layer name="ActiveLayer" state="enabled"/>
    <layer name="MutedLayer" state="disabled"/>
  </layers>
  <definitions>
    <Definition classid="UserCmpDefn" name="Main" id="1">
      <schematic classid="UserCanvas">
        <Bus name="B1" id="B1" x="0" y="0" length="20" vbase="115"/>
        <User classid="UserCmp" defn="master:source_3" id="SRC1" x="0" y="0" orient="0" layer="ActiveLayer">
          <param name="Name" value="Grid"/>
          <param name="V" value="V_GRID"/>
          <port name="N" kind="electrical" dim="3" x="20" y="0"/>
        </User>
        <User classid="UserCmp" defn="master:resistor" id="R_ON" x="80" y="0" orient="0" layer="ActiveLayer">
          <param name="R" value="R_LOAD"/>
          <port name="p1" kind="electrical" dim="3" x="-18" y="0"/>
          <port name="p2" kind="electrical" dim="3" x="18" y="0"/>
        </User>
        <User classid="UserCmp" defn="master:resistor" id="R_OFF" x="160" y="0" orient="0" layer="MutedLayer">
          <param name="R" value="99.0"/>
          <port name="p1" kind="electrical" dim="3" x="-18" y="0"/>
          <port name="p2" kind="electrical" dim="3" x="18" y="0"/>
        </User>
      </schematic>
    </Definition>
  </definitions>
</project>`;
    const proj = parsePscx(xml);
    assert.deepEqual(proj.globalSubstitutions, { R_LOAD: "42.5 [ohm]", V_GRID: "115.0 [kV]" });

    const rOn = proj.rootModule.components.find((c) => c.id === "R_ON");
    const rOff = proj.rootModule.components.find((c) => c.id === "R_OFF");
    assert.equal(rOn?.layer, "ActiveLayer");
    assert.equal(rOn?.disabled, undefined);
    assert.equal(rOff?.layer, "MutedLayer");
    assert.equal(rOff?.disabled, true);

    const net = extractEmtNetlist(proj);
    const brOn = net.branches.find((b) => b.id === "R_ON");
    assert.ok(brOn, "Active-layer resistor must be lowered");
    assert.equal(brOn.resistanceOhm, 42.5);
    assert.equal(
      net.branches.find((b) => b.id === "R_OFF"),
      undefined,
      "Disabled-layer resistor must be omitted",
    );

    const src = net.sources.find((s) => s.id === "SRC1");
    assert.ok(src && Math.abs(src.vPeakKv - (115 * Math.SQRT2) / Math.sqrt(3)) < 1e-6);
  });

  it("wires TLineDefn geometry from parsePscx through LineConstantsSolver into EmtNetlist", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="TLineWireUp" version="5.0.0">
  <definitions>
    <Definition classid="TLineDefn" name="Corridor500" id="TL_DEF">
      <paramlist>
        <param name="Length" value="120.0"/>
        <param name="Frequency" value="60.0"/>
        <param name="Rho" value="100.0"/>
        <param name="ModelType" value="fdpm"/>
      </paramlist>
      <schematic>
        <User classid="UserCmp" defn="master:Line_Tower_3-Flat" id="T1" x="100" y="100">
          <param name="H" value="28.0"/>
          <param name="D" value="11.0"/>
          <param name="R_cond" value="0.016"/>
          <param name="Rdc" value="0.032"/>
          <param name="Bundle" value="3"/>
          <param name="BundleSpacing" value="0.45"/>
        </User>
      </schematic>
    </Definition>
    <Definition classid="UserCmpDefn" name="Main" id="1">
      <schematic classid="UserCanvas">
        <User classid="UserCmp" defn="master:tline" id="TL1" x="100" y="100">
          <param name="Name" value="Corridor500"/>
          <port name="in" kind="electrical" dim="3" x="-36" y="0"/>
          <port name="out" kind="electrical" dim="3" x="36" y="0"/>
        </User>
      </schematic>
    </Definition>
  </definitions>
</project>`;
    const proj = parsePscx(xml);
    assert.ok(proj.tlineDefinitions?.has("Corridor500"));
    const net = extractEmtNetlist(proj);
    const tl = net.transmissionLines.find((t) => t.id === "TL1");
    assert.ok(tl, "TLine instance should be lowered");
    assert.equal(tl.lengthKm, 120);
    assert.equal(tl.modelType, "fdpm");
    assert.ok(tl.poles && tl.poles.length > 0, "Should inherit rational poles from TLineDefn");
    assert.ok(tl.l0PerKm !== undefined && tl.l0PerKm > tl.lPerKm, "Zero-seq L0 should exceed positive-seq L1");
  });

  const corpusFiles = findFiles(corpusDir);
  describe(
    "corpus lint noise ratchet",
    { skip: corpusFiles.length === 0 ? `no corpus at ${corpusDir}` : false },
    () => {
      before(() => {
        clearPscadSources();
        for (const f of corpusFiles) registerPscadSource(f, readFileSync(f, "utf8"));
      });
      after(() => {
        clearPscadSources();
      });

      it("keeps real-world corpus diagnostics drastically below historical baselines", () => {
        const MAX_LINTS: Record<string, number> = {
          "DC_EMT_compare.pscx": 100,
          "DC_EMT_demo.pscx": 45,
          "DC_EMT_lib.pslx": 45,
        };
        for (const f of corpusFiles) {
          const name = path.basename(f);
          const diags = lintPscx(parsePscx(readFileSync(f, "utf8")));
          console.log(`${name}: ${diags.length} lint diagnostics`);
          if (name in MAX_LINTS) {
            assert.ok(diags.length <= MAX_LINTS[name]!, `${name}: ${diags.length} > max ${MAX_LINTS[name]}`);
          }
        }
      });
    },
  );
});
