// SPDX-License-Identifier: AGPL-3.0-or-later

import { IOF_IRIS, language, PHYSICAL_DOMAIN_IRIS } from "@modelscript/dsl";
import { canIndexVec, indexVecDocument } from "./indexing.js";

/**
 * DSL language specification for VEC (Vehicle Electric Container / VDA 4968) XML files (`.vec`).
 */
export const vecLanguage = language({
  name: "vec",
  displayName: "VEC (VDA 4968)",
  fileExtensions: [".vec"],
  maturity: "experimental",
  indexing: {
    canIndex: canIndexVec,
    indexFile: indexVecDocument,
  },
  ontology: {
    classes: {
      ConnectorHousingRole: IOF_IRIS.Component,
      WireRole: IOF_IRIS.Component,
      Splice: IOF_IRIS.Component,
      VecContent: IOF_IRIS.Assembly,
    },
    ports: {
      Cavity: { portClass: IOF_IRIS.Pin, physicalDomain: PHYSICAL_DOMAIN_IRIS.ElectricalPort },
    },
  },
});

export default vecLanguage;
