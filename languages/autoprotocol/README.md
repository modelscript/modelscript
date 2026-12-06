# @modelscript/autoprotocol

**Maturity:** Pre-Alpha · **Extensions:** `.ap.json`, `.autoprotocol.json`, `.json`

Autoprotocol laboratory liquid-handling and thermal protocol (`.json`) grammar, parser, pre-flight protocol safety linter, linear-memory `DAEBuilder` container volume and temperature lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseAutoprotocol`)**: Parses Autoprotocol JSON documents (`refs`, `instructions`: `pipette`, `dispense`, `incubate`, `thermocycle`, `spin`, `absorbance`) with unit-aware volume (`uL`), duration (`s`), and temperature (`C`) extraction.
- **Pre-Flight Protocol Linter (`lintAutoprotocol`)**: Validates undefined container references, negative liquid volumes or step durations, out-of-range thermal setpoints (`[-196, 110] C`), and invalid thermocycle counts.
- **Direct `DAEBuilder` Lowering (`lowerAutoprotocolToDae`)**: Lowers per-container liquid volume (`V_<container>_uL`), volumetric flow (`Q_net_<container>_uL_s`), and thermal state (`T_<container>_C`) ODEs into ModelScript's zero-GC `DAEBuilder`.
- **LSP Services (`validateAutoprotocol`, `getAutoprotocolDocumentSymbols`, `getAutoprotocolHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run Autoprotocol parser, linter, DAE, and LSP unit tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
