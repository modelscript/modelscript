// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";
import { BIO_CHEMISTRY_FAULTS } from "./bio-chemistry.js";
import { BIOMECH_MEDICAL_IMAGING_FAULTS } from "./biomech-medical-imaging.js";
import { CAD_CAM_FEA_CFD_FAULTS } from "./cad-cam-fea-cfd.js";
import { CHEM_POWER_EARTH_ASTRO_FAULTS } from "./chem-power-earth-astro.js";
import { HDL_EDA_AND_SYNCHRONOUS_FAULTS } from "./hdl-eda-and-synchronous.js";
import { HERITAGE_SIM_AND_SYSTEMS_FAULTS } from "./heritage-sim-and-systems.js";
import { NUCLEAR_THERMAL_AERO_OPT_FAULTS } from "./nuclear-thermal-aero-opt.js";

/**
 * Domain-authentic, order-independent stackable fault catalog for bio/medical,
 * chemistry, C/Fortran, heritage 1960s-1980s simulation, HDL/EDA, nuclear/thermal/aero,
 * optimization, CAD/CAM/FEA/CFD, hydrology, seismic, and astronomy formats (68 slugs).
 */
export const BIO_MEDICAL_HERITAGE_SIM_FAULTS: Record<string, readonly FaultDefinition[]> = {
  ...BIO_CHEMISTRY_FAULTS,
  ...BIOMECH_MEDICAL_IMAGING_FAULTS,
  ...HERITAGE_SIM_AND_SYSTEMS_FAULTS,
  ...HDL_EDA_AND_SYNCHRONOUS_FAULTS,
  ...NUCLEAR_THERMAL_AERO_OPT_FAULTS,
  ...CAD_CAM_FEA_CFD_FAULTS,
  ...CHEM_POWER_EARTH_ASTRO_FAULTS,
};
