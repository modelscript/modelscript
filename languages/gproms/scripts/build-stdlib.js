// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGpromsCleanroomSchemas } from "../src/catalog/gproms-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gproms",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGpromsCleanroomSchemas,
  description: (count) =>
    `Cleanroom gPROMS Process Model Library (PML) & thermodynamic property package standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
