// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildJcampDxCleanroomSchemas } from "../src/catalog/jcamp-dx-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "jcamp-dx",
  importMetaUrl: import.meta.url,
  buildSchemas: buildJcampDxCleanroomSchemas,
  description: (count) =>
    `Cleanroom IUPAC JCAMP-DX 4.24/5.01 analytical spectroscopy standard library (${count} schemas, IR functional-group bands, AssemblyScript WASM runtime)`,
});
