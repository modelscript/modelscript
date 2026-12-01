// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildMlxtranCleanroomSchemas } from "../src/catalog/mlxtran-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "mlxtran",
  importMetaUrl: import.meta.url,
  buildSchemas: buildMlxtranCleanroomSchemas,
  description: (count) =>
    `Cleanroom Monolix Mlxtran PK/PD/TMDD/TGI standard model library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
