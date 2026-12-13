// SPDX-License-Identifier: AGPL-3.0-or-later

import { IOF_IRIS, language } from "@modelscript/dsl";
import { canIndexLinLdf, indexLinLdfDocument } from "./indexing.js";

/**
 * DSL language specification for LIN Description Files (`.ldf`).
 */
export const linLdfLanguage = language({
  name: "lin-ldf",
  displayName: "LIN Description File (LDF)",
  fileExtensions: [".ldf"],
  maturity: "experimental",
  indexing: {
    canIndex: canIndexLinLdf,
    indexFile: indexLinLdfDocument,
  },
  ontology: {
    classes: {
      LinNode: IOF_IRIS.Component,
      LinFrame: IOF_IRIS.SystemInterface,
      LinSignal: IOF_IRIS.DesignSpecification,
      LinNetwork: IOF_IRIS.Assembly,
    },
  },
});

export default linLdfLanguage;
