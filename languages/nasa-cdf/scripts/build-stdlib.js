// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildNasaCdfCleanroomSchemas } from "../src/catalog/nasa-cdf-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "nasa-cdf",
  importMetaUrl: import.meta.url,
  buildSchemas: buildNasaCdfCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA CDF / ISTP-SPDF space-physics metadata & magnetometer/plasma telemetry standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
