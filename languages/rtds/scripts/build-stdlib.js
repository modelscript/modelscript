// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildRtdsCleanroomSchemas } from "../src/catalog/rtds-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "rtds",
  importMetaUrl: import.meta.url,
  buildSchemas: buildRtdsCleanroomSchemas,
  description: (count) =>
    `Cleanroom RTDS / RSCAD Master Component Library (${count} EMT schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
