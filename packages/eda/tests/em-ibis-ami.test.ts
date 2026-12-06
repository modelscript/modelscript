// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateAmiCtleResponse,
  parseIbisAmi,
  parseOpenEmsXml,
  serializeOpenEmsXml,
  validateIbisAmi,
  validateOpenEmsCfl,
} from "../src/index.js";

describe("3D EM (openEMS) & SerDes Signal Integrity (IBIS-AMI)", () => {
  it("parses/serializes openEMS XML and checks 3D CFL & lambda/10 mesh bounds", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <openEMS>
      <FDTD NumberOfTimesteps="50000" endCriteria="1e-5" Timestep="1e-12">
        <Excitation Type="0" f0="2.4e9" fc="1.0e9" />
        <BoundaryCond xmin="PML_8" xmax="PML_8" ymin="PML_8" ymax="PML_8" zmin="PML_8" zmax="PML_8" />
      </FDTD>
      <ContinuousStructure>
        <Properties>
          <Metal Name="patch" />
          <Material Name="FR4" Epsilon="4.4" />
        </Properties>
        <RectilinearGrid DeltaUnit="1e-3">
          <XLines>0,1,2,3</XLines>
          <YLines>0,1,2,3</YLines>
          <ZLines>0,1,2,3</ZLines>
        </RectilinearGrid>
      </ContinuousStructure>
    </openEMS>`;

    const sim = parseOpenEmsXml(xml);
    assert.equal(sim.f0Hz, 2.4e9);
    assert.equal(sim.properties.length, 2);

    const ok = validateOpenEmsCfl(sim);
    assert.equal(ok.valid, true);
    assert.ok(ok.cellsPerLambdaMin > 50);

    // Violate CFL by setting timestep = 1e-10 s (> ~1.92e-12 s for 1mm cubic cell)
    const bad = parseOpenEmsXml(serializeOpenEmsXml({ ...sim, timestepSec: 1e-10 }));
    const fail = validateOpenEmsCfl(bad);
    assert.equal(fail.valid, false);
    assert.ok(fail.issues.some((i) => i.code === "OPENEMS_CFL_VIOLATION"));
  });

  it("parses/validates IBIS-AMI (.ami) and computes CTLE peaking frequency response", () => {
    const amiText = `
      (rx_ctle
        (Description "28G SerDes CTLE")
        (Reserved_Parameters
          (AMI_Version (Usage Info) (Type String) (Value "6.1"))
          (Init_Returns_Impulse (Usage Info) (Type Boolean) (Value True))
          (GetWave_Exists (Usage Info) (Type Boolean) (Value True))
        )
        (Model_Specific
          (Peaking_Gain_dB (Usage In) (Type Float) (Default 6.0))
        )
      )
    `;
    const ami = parseIbisAmi(amiText);
    assert.equal(ami.rootName, "rx_ctle");
    assert.equal(ami.reservedParameters["AMI_Version"], "6.1");
    assert.equal(validateIbisAmi(ami).valid, true);

    const resp = evaluateAmiCtleResponse({ dcGainLinear: 0.5, fzHz: 2e9, fp1Hz: 8e9, fp2Hz: 20e9 }, [1e6, 5e9, 100e9]);
    assert.ok(resp[0]!.magDb < 0); // DC attenuation ~ -6 dB
    assert.ok(resp[1]!.magDb > resp[0]!.magDb); // High-frequency boost near 5 GHz
  });
});
