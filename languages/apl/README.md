# `@modelscript/apl`

ModelScript language package for **APL** (_A Programming Language_, Kenneth E. Iverson, 1962/1966).

## Historical & Technical Overview

Introduced by Kenneth E. Iverson in _A Programming Language_ (1962) and implemented in 1966 on the IBM System/360 as **APL\360**, APL is the foundational array-oriented mathematical programming language. Computation is expressed concisely via right-to-left evaluation of scalar and multidimensional array primitives (`←`, `⍴`, `⍳`, `⌈`, `⌊`, `∘.`, `×`, `÷`, `⋆`, `○`), functional reductions (`+/`, `×/`), inline dfns (`{ ... }`), and traditional del-defined functions (`∇ ... ∇`).

## Package Capabilities

- **DSL WASM GLR Grammar (`./language`)**: Formal `@modelscript/dsl` specification for `.apl`, `.aplf`, and `.dyalog` files with APL glyph tokenization and content sniffing (`[←∇⍴⍳⌈⌊∘⎕]`).
- **Cleanroom Parser (`./parser`)**: Right-to-left expression parser supporting numeric strands (with high-minus `¯`), `⍝` comments, `⋄` statement separators, dfns, and `∇` tradfn blocks.
- **Static Linter (`./lints`)**: Diagnostics `APL1001`–`APL4001` covering syntax, unclosed `∇` tradfns, undefined symbols, domain/shape mismatches, and unused bindings.
- **DAE Lowering (`./dae`)**: Lowers named scalar/array expressions, reductions (`TensorReduce`), outer/inner products, and dfns/tradfns directly into `@modelscript/runtime`'s `DAEBuilder`.
- **LSP Services (`./lsp`)**: Validation diagnostics, hierarchical document symbols, glyph/symbol hover documentation, and prefix completions.
