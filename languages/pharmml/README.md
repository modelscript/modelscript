# @modelscript/pharmml

**Maturity:** Pre-Alpha · **Extensions:** `.pharmml`, `.xml`

DDMoRe PharmML (Pharmacometrics Markup Language) XML parser, validator, linear-memory `DAEBuilder` PK/PD ODE lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR XML Parser (`parsePharmml`)**: Parses `VariabilityModel`, `ParameterModel`, `StructuralModel`, `ObservationModel`, and `TrialDesign` hierarchies, including Content MathML / PharmML `<math:Binop>`, `<ct:SymbRef>`, and infix equations.
- **Pre-Flight Pharmacometrics Linter (`lintPharmml`)**: Checks missing structural parameters, invalid variability levels and references, and negative/non-positive clearance and volume parameters.
- **Direct `DAEBuilder` Lowering (`lowerPharmmlToDae`)**: Lowers population/individual parameters, PK/PD compartmental ODEs (`DerivativeVariable`), algebraic variables, and observation outputs into ModelScript's zero-GC `DAEBuilder`.
- **LSP Services (`validatePharmml`, `getPharmmlDocumentSymbols`, `getPharmmlHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run PharmML parser, linter, DAE, and LSP unit tests      |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
