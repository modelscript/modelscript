// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAsn1CleanroomSchemas } from "../src/catalog/asn1-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "asn1",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAsn1CleanroomSchemas,
  description: (count) =>
    `Cleanroom ISO/ITU-T X.680 ASN.1 universal tags & 1980s protocol schemas standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
