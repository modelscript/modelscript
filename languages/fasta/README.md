# `@modelscript/fasta`

**FASTA / FASTQ** language support for ModelScript (FASTA: 1985, David J. Lipman & William R. Pearson; FASTQ: Sanger Institute).

## Overview

`@modelscript/fasta` provides a declarative `@modelscript/dsl` WASM GLR grammar, cleanroom sequence parser, semantic linter, workspace indexing with GenBank coexistence sniffing, LSP services, and direct `DAEBuilder` lowering for bioinformatics nucleotide and protein sequence files (`.fastq`, `.fna`, `.faa`, `.fasta`, `.fa`).

## Capabilities

- **DSL Grammar (`src/language.ts`)**: Native `@modelscript/dsl` grammar for FASTA (`>id description` + sequence lines), legacy `;` comments, and FASTQ (`@id`, sequence, `+`, Phred quality scores).
- **Cleanroom Parser (`src/parser/index.ts`)**: Extracts sequence records, `key=value` header attributes, molecule kind (`dna`, `rna`, `protein`), GC-content percentage, molecular weight estimate (Daltons), and mean Phred quality score.
- **Linter (`src/lints/index.ts`)**: Validates syntax (`FASTA1001`–`FASTA1002`), duplicate/empty sequence identifiers (`FASTA2001`–`FASTA2002`), FASTQ sequence/quality length parity and IUPAC residue alphabets (`FASTA3001`–`FASTA3004`), and read quality / mixed-format warnings (`FASTA4001`–`FASTA4003`).
- **DAE Lowering (`src/dae/index.ts`)**: Lowers `sequence_count`, `total_residue_length`, `gc_content_percent`, `molecular_weight_da`, per-sequence metrics, and GC-dependent hybridization/denaturation ODE dynamics into `@modelscript/runtime`'s `DAEBuilder`.
- **Workspace Indexing (`src/indexing.ts`)**: Content-sniffs `.fasta`/`.fa` via `/^\s*[>@]/m` while yielding to GenBank files containing `LOCUS\s+`.
- **LSP Services (`src/lsp.ts`)**: Provides diagnostics, document symbols, sequence/Phred hover inspection, and IUPAC/header completions.
