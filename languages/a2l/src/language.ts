// SPDX-License-Identifier: AGPL-3.0-or-later

import { IOF_IRIS, language } from "@modelscript/dsl";
import { canIndexA2l, indexA2lDocument } from "./indexing.js";

/**
 * DSL language specification for ASAM MCD-2 MC / ASAP2 calibration files (`.a2l`).
 */
export const a2lLanguage = language({
  name: "a2l",
  displayName: "ASAM ASAP2 (A2L)",
  fileExtensions: [".a2l"],
  maturity: "experimental",
  indexing: {
    canIndex: canIndexA2l,
    indexFile: indexA2lDocument,
  },
  ontology: {
    classes: {
      Measurement: IOF_IRIS.DesignSpecification,
      Characteristic: IOF_IRIS.DesignSpecification,
      A2lModule: IOF_IRIS.Component,
      A2lProject: IOF_IRIS.Assembly,
    },
  },
});

export default a2lLanguage;
