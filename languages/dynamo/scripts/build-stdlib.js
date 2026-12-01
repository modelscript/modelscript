// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildDynamoCleanroomSchemas } from "../src/catalog/dynamo-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "dynamo",
  importMetaUrl: import.meta.url,
  buildSchemas: buildDynamoCleanroomSchemas,
  description: (count) =>
    `Cleanroom MIT DYNAMO System Dynamics standard library (${count} functions, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
