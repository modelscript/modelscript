// SPDX-License-Identifier: AGPL-3.0-or-later

import { IOF_IRIS, language, PHYSICAL_DOMAIN_IRIS } from "@modelscript/dsl";
import { canIndexKbl, indexKblDocument } from "./indexing.js";

/**
 * DSL language specification for KBL (Kabelbaumliste / VDA 4964) XML harness files (`.kbl`).
 */
export const kblLanguage = language({
  name: "kbl",
  displayName: "KBL (VDA 4964)",
  fileExtensions: [".kbl"],
  maturity: "experimental",
  indexing: {
    canIndex: canIndexKbl,
    indexFile: indexKblDocument,
  },
  ontology: {
    classes: {
      ConnectorOccurrence: IOF_IRIS.Component,
      WireOccurrence: IOF_IRIS.Component,
      Splice: IOF_IRIS.Component,
      Harness: IOF_IRIS.Assembly,
    },
    ports: {
      Cavity: { portClass: IOF_IRIS.Pin, physicalDomain: PHYSICAL_DOMAIN_IRIS.ElectricalPort },
    },
  },
});

export default kblLanguage;
