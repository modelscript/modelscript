// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Data-Driven Architecture Diagram Generator
 *
 * Renders light and dark SVG architecture diagrams for the root README.md
 * (or any declarative `ArchDiagramSpec` JSON file) using the shared
 * ModelScript academic publication layout engine (`arch-diagram.ts`).
 *
 * Usage:
 *   npx tsx scripts/build/render-architecture-svg.ts
 *   npx tsx scripts/build/render-architecture-svg.ts <spec.json> <out-dir> <basename>
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderArchDiagramSvg,
  type ArchDiagramSpec,
} from "../../apps/docs/docs/.vitepress/theme/util/arch-diagram.js";

function main(): void {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..", "..");

  const specPath = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.join(scriptDir, "architecture-diagram.json");
  const outDir = process.argv[3]
    ? path.resolve(process.cwd(), process.argv[3])
    : path.join(repoRoot, "apps", "docs", "docs", "public");
  const baseName = process.argv[4] ?? "architecture";

  const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as ArchDiagramSpec;

  fs.mkdirSync(outDir, { recursive: true });

  const lightPath = path.join(outDir, `${baseName}-light.svg`);
  const darkPath = path.join(outDir, `${baseName}-dark.svg`);

  fs.writeFileSync(lightPath, renderArchDiagramSvg(spec, "light"), "utf8");
  fs.writeFileSync(darkPath, renderArchDiagramSvg(spec, "dark"), "utf8");

  console.log(`Generated ${path.relative(repoRoot, lightPath)}`);
  console.log(`Generated ${path.relative(repoRoot, darkPath)}`);
}

main();
