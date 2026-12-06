# `@modelscript/csound` — Csound / MUSIC-N Language Package

Cleanroom `@modelscript/dsl` grammar, parser, semantic linter, LSP services, and direct `DAEBuilder` lowering for **Csound / MUSIC-N** (1957–1985, MIT).

## Historical Background

The **MUSIC-N** family began with Max Mathews' **MUSIC I** (1957) at Bell Telephone Laboratories, pioneering computer music synthesis via modular **unit generators** (oscillators, envelopes, filters, and adders) patched together inside instrument definitions and driven by numeric note cards. Subsequent generations (**MUSIC II–V**, **MUSIC 360**, and **MUSIC 11**) culminated in **Csound** (1985), created by Barry Vercoe at the MIT Media Lab as a portable C implementation supporting arbitrary sample rates (`sr`), control rates (`kr`, `ksmps`), multi-channel audio (`nchnls`, `0dbfs`), orchestra definitions (`.orc`), score event sheets (`.sco`), and unified XML-wrapped `.csd` synthesis files.

## Supported Features

- **File Formats**: `.orc` (orchestra), `.sco` (score), and `.csd` (`<CsoundSynthesizer>`, `<CsInstruments>`, `<CsScore>`).
- **Orchestra Syntax**: Header constants (`sr`, `kr`, `ksmps`, `nchnls`, `0dbfs`), `instr`/`endin` instrument blocks, rate-prefixed variables (`i`, `k`, `a`, `g`, `p1..pn`), arithmetic expressions, `;` comments, and unit generators (`oscil`, `poscil`, `linen`, `adsr`, `butterlp`, `out`, `outs`, etc.).
- **Score Syntax**: Function table generators (`f`), instrument note events (`i`), tempo cards (`t`), section markers (`s`, `a`), and end-of-score markers (`e`).
- **DAE Lowering (`lowerCsoundToDae`)**: Lowers `sr`, `kr`, `ksmps`, instrument count, score parameters, and oscillator phase differential equations (`der(phase) = 2 * pi * freq`) directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
- **LSP & Diagnostics**: Syntax/unclosed-block checks (`CSD1001`–`CSD1002`), duplicate/undefined symbol checks (`CSD2001`–`CSD2002`), header/arity consistency (`CSD3001`–`CSD3002`), and missing-output/unknown-opcode warnings (`CSD4001`–`CSD4002`).
