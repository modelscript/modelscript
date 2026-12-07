# @modelscript/docs

Unified `modelscript.org` documentation portal and automated **ModelScript Reference Manual** PDF generator, powered by VitePress, KaTeX, Mermaid, Three.js, and headless Chromium.

---

## Architecture & Structure

### 1. VitePress Documentation Portal (`docs/`)

The documentation portal (`docs/`) is organized into eight comprehensive sections covering the entire polyglot ModelScript and ModelScript Network platform:

- **Guides (`docs/guide/`)**: Platform introduction, installation & system requirements, first polyglot workspace walkthrough, and enterprise hub administration.
- **ModelScript Network (`docs/network/`)**: Federated scientific & engineering network (`modelscript.net`), package registry, executable Spaces, scholarly citations, Git vault, and Cloud HPC compute profiles.
- **Compiler & Pipeline Architecture (`docs/architecture/`)**: End-to-end compilation pipeline, native WebAssembly GLR parser, Salsa `QueryEngine` memoization, linear-memory `DAEBuilder` arena, Triple Graph Grammars (TGG), 22-oracle Nelson-Oppen Theory Coordinator, numerical ODE/DAE solvers, and SIL / real-time HIL WebAssembly runtime.
- **Comprehensive Algorithms Catalog (`docs/algorithms/`)**: Mathematical derivations and complexity bounds for Pantelides index reduction, Tarjan BLT partitioning, Cellier-Elmqvist tearing, acausal connector balancing, automatic differentiation & saltation matrices, ODE/DAE solvers, optimization, SMT/Nelson-Oppen, CHC/IC3 verification, abstract interpretation (intervals, octagons, zonotopes), E-graphs, linear-memory arenas, surrogates, SDP/BVP/CSG, and Sugiyama/Manhattan A\* diagram layout.
- **Polyglot Languages & Formats (`docs/languages/`)**: Deep-dive language references covering **251 documented languages** across **252 total language packages** spanning 15 domain groups (with **93 built-in clean-room standard libraries**) — Systems Engineering, Power/RF/Telecom/Electronics, Fluid/Process/Subsurface/Water/Nuclear, Multibody/Automotive/Robotics/Marine/Rail, Aerospace/Controls, 3D CAD/CAE/Metrology, Chemistry/Biology/Scientific Code, Radiology/Oncology/Surgical CAS, Heritage/Telemetry/Data Formats, and Digital Humanities.
- **12 Industries (`docs/industries/`)**: Vertical engineering solutions across Aerospace & Aviation, Electric Power & Utilities, Oil/Gas & Process, Automotive & EV, Railway & Rolling Stock, Robotics & Autonomous Systems, Semiconductors & RF, Nuclear Energy, Civil Water & Infrastructure, Smart Buildings & HVAC, Pharmaceuticals & Synthetic Biology, and Medical Devices, Radiology & Surgical Robotics.
- **Command-Line Interface (`docs/cli/`)**: Complete flag and subcommand reference for all 190 top-level (227 total) commands in the `msx` (`modelscript`) CLI.
- **Reference & Diagnostics (`docs/reference/`)**: Compiler linter rules (`M1xxx`–`M9xxx`, `S1xxx`–`S5xxx`), standards & export formats, and MCP server (`@modelscript/mcp`, 281 tools) + VS Code IDE (`@modelscript/ide-client`, registered viewTypes/panels) reference.

### 2. Automated PDF Reference Manual Generator (`scripts/generate-pdf.ts`)

The `pnpm run build:pdf` script (`scripts/generate-pdf.ts`) compiles the markdown documentation into a single typeset, publication-grade PDF manual (`docs/public/modelscript-reference-manual.pdf`):

- **Server-Side KaTeX Math Rendering**: Compiles all inline (`$...$`) and display (`$$...$$`) LaTeX differential equations, matrices, and formal inference rules via `katex.renderToString`.
- **Single-Bundle HTML Assembly**: Concatenates all chapters in `DOCUMENT_STRUCTURE` order with cover page, hierarchical Table of Contents, internal cross-document anchor rewriting, syntax-highlighted code blocks, and print-optimized `@page` CSS pagination rules.
- **Headless Chromium Print-to-PDF**: Invokes headless Chromium / Google Chrome (`--headless --print-to-pdf`) to emit `docs/public/modelscript-reference-manual.pdf` for offline distribution and download from the documentation navbar.

---

## Commands & Scripts

| Script                          | Command                                         | Description                                                                                                |
| :------------------------------ | :---------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `pnpm run dev`                  | `tsx scripts/stage-lsp-assets.ts && vitepress…` | Stage LSP assets and start local VitePress development server with hot module replacement (HMR)            |
| `pnpm run build`                | `tsx scripts/check-docs.ts && … && vitepress…`  | Verify doc links/integrity, stage LSP assets, and build production static site into `docs/.vitepress/dist` |
| `pnpm run build:pdf`            | `tsx scripts/generate-pdf.ts`                   | Generate the complete PDF Reference Manual (`docs/public/modelscript-reference-manual.pdf`)                |
| `pnpm run preview`              | `vitepress preview docs`                        | Preview the built production site locally                                                                  |
| `pnpm run check`                | `tsx scripts/gen-*.ts --check && ...`           | Verify that all generated CLI, lint, language, example, benchmark, and MCP tables are in sync              |
| `pnpm run gen`                  | `npm run gen:cli && ...`                        | Regenerate all data tables (`cli`, `lint`, `lang`, `examples`, `benchmarks`, `mcp`, OpenGraph)             |
| `pnpm run gen:cli`              | `tsx scripts/gen-cli-data.ts`                   | Generate CLI command reference tables from `@modelscript/cli` (190 top-level / 227 total)                  |
| `pnpm run gen:lint`             | `tsx scripts/gen-lint-rules.ts`                 | Generate compiler and domain linter diagnostic tables across all language packages                         |
| `pnpm run gen:lang`             | `tsx scripts/gen-language-data.ts`              | Generate 251-language catalog metadata and maturity tier tables                                            |
| `pnpm run gen:examples`         | `tsx scripts/gen-language-examples.ts`          | Extract and synchronize canonical code examples across language packages                                   |
| `pnpm run gen:benchmarks`       | `tsx scripts/gen-benchmark-data.ts`             | Generate industrial benchmark and performance comparison tables                                            |
| `pnpm run gen:mcp`              | `tsx scripts/gen-mcp-data.ts`                   | Generate MCP server tool and resource reference data from `@modelscript/mcp` (281 tools)                   |
| `pnpm run gen:readme-languages` | `tsx scripts/gen-readme-languages.ts`           | Sync the 251-language catalog tables in the root `README.md`                                               |
| `pnpm run gen:og`               | `tsx scripts/gen-og.ts`                         | Generate OpenGraph social preview cards for documentation pages                                            |
| `pnpm run test`                 | `node ../../scripts/ci/test-runner.js`          | Run documentation data-generator and link verification tests                                               |
| `pnpm run typecheck`            | `tsc --noEmit`                                  | Run TypeScript typechecking across docs and scripts                                                        |
| `pnpm run lint`                 | `eslint docs scripts --no-warn-ignored`         | Lint markdown docs and TypeScript scripts                                                                  |
| `pnpm run clean`                | `rimraf docs/.vitepress/dist`                   | Clean built VitePress output directory                                                                     |
