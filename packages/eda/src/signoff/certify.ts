// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProofManifestGenerator, type DigitalThreadProofManifest, type ProofManifestItem } from "@modelscript/runtime";
import type { TapeoutResult } from "../pnr/tapeout.js";
import type { AffineStaResult } from "../sta/affine-sta.js";
import type { ElectroThermalResult } from "./electro-thermal.js";
import type { GdsiiLvsResult, SignoffDrcResult } from "./lvs-drc.js";
import type { SiliconYieldResult } from "./yield-uq.js";

export interface TapeoutCertificationInput {
  rtlSource: string;
  tapeout: TapeoutResult;
  sta: AffineStaResult;
  lvs: GdsiiLvsResult;
  drc: SignoffDrcResult;
  yieldResult?: SiliconYieldResult | undefined;
  thermalResult?: ElectroThermalResult | undefined;
  gitCommitSha?: string | undefined;
}

/**
 * Generates a tamper-evident SHA-256 Digital Thread `ProofManifest` certifying
 * RTL source, SAT LEC, VF2 LVS, Affine PVT STA, Signoff DRC, and Yield/Thermal gates.
 */
export function certifyTapeoutManifest(input: TapeoutCertificationInput): DigitalThreadProofManifest {
  const rtlHash = ProofManifestGenerator.hashContent(input.rtlSource);
  const gdsHash = ProofManifestGenerator.hashContent(input.tapeout.gdsBytes);
  const modName = input.tapeout.moduleName || "TOP";

  const items: ProofManifestItem[] = [
    {
      domain: "formal_proof",
      identifier: `eda://${modName}/sat_lec`,
      sha256: rtlHash,
      verificationStatus:
        input.tapeout.lec === null ? "UNCHECKED" : input.tapeout.lec.equivalent ? "UNSAT" : "FALSIFIED",
      engine: "cdcl_sat",
      rigor: "rigorous",
    },
    {
      domain: "formal_proof",
      identifier: `eda://${modName}/vf2_lvs`,
      sha256: gdsHash,
      verificationStatus: input.lvs.equivalent ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "vf2_isomorphism",
      rigor: "rigorous",
    },
    {
      domain: "formal_proof",
      identifier: `eda://${modName}/affine_pvt_sta`,
      sha256: gdsHash,
      verificationStatus: input.sta.wnsNs >= 0 ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "affine_cppr_sta",
      rigor: "float-sound",
    },
    {
      domain: "cad",
      identifier: `eda://${modName}/gdsii_signoff_drc`,
      sha256: gdsHash,
      verificationStatus: input.drc.clean ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "gdsii_drc",
      rigor: "rigorous",
    },
  ];

  if (input.yieldResult) {
    items.push({
      domain: "cad",
      identifier: `eda://${modName}/yield_uq`,
      sha256: ProofManifestGenerator.hashContent(JSON.stringify(input.yieldResult)),
      verificationStatus: input.yieldResult.betaSigma >= 3.0 ? "CERTIFIED_SAFE" : "UNCHECKED",
      engine: "qmc_form_sobol",
      rigor: "float-sound",
    });
  }

  if (input.thermalResult) {
    items.push({
      domain: "cad",
      identifier: `eda://${modName}/electro_thermal`,
      sha256: ProofManifestGenerator.hashContent(`${input.thermalResult.maxTempC}:${input.thermalResult.maxIrDropMv}`),
      verificationStatus: input.thermalResult.maxTempC <= 125.0 ? "CERTIFIED_SAFE" : "FALSIFIED",
      engine: "sor_thermal_ir",
      rigor: "float-sound",
    });
  }

  return ProofManifestGenerator.generateManifest(items, input.gitCommitSha ?? "HEAD");
}
