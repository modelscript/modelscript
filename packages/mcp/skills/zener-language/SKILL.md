---
name: zener-language
description: Canonical Diode Zener (.zen Starlark) hardware capture, sandboxed elaboration (loops, conditionals, functions, @stdlib generics, io/config, Module), MNA DAE analysis, and direct PCB compilation.
---

# Zener (`.zen` Starlark) Language Workflow

Use this skill when authoring, analyzing, linting, or compiling Diode Zener (`.zen`) Starlark hardware descriptions directly inside ModelScript.

## 1. Canonical Zener (`.zen`) Idioms

- **Stdlib loads**: `load("@stdlib/generics/Resistor.zen", "Resistor")`, `load("@stdlib/generics/Capacitor.zen", "Capacitor")`, `load("@stdlib/interfaces.zen", "I2C", "Power", "Ground", "Net")`
- **Nets & Rails**: `vcc = Power("3V3", voltage="3.3V")`, `gnd = Ground("GND")`, `sig = Net("SIG")`
- **Module I/O & Configuration**: `vcc = io("vcc", Power)`, `has_led = config("has_led", bool, default=True)`
- **Components & Parameterized Loops**:
  - `Resistor(name="R1", value="10k", package="0603", P1=vcc, P2=sig)`
  - `Component(name="U1", footprint="SOIC-8", mpn="...", pins={"1": vcc, "2": gnd})`
  - `for i in range(4): Resistor(...)` and `def led_channel(idx, rail): ...`
- **Design Checks**: `check(len(nets) > 0, "Circuit must define nets")`

## 2. Elaboration, MNA DAE & Linting

1. Run `ecad_zener_analyze` with `zenerSource` (and optional `files` map for `Module()` / relative `load()`, plus `configs` overrides).
2. Inspect `diagnostics` (`Z1001` syntax, `Z2001` unresolved load, `Z2002` duplicate component, `Z3001` sandbox budget, `Z4001` failed `check()`, `Z4002` dangling net), `bom`, and MNA `dae` variable/equation balance.

## 3. Direct Compilation to KiCad PCB or Atopile

- Run `ecad_zener_to_pcb` to elaborate the Starlark design, synthesize footprints, autoplace, autoroute, run DRC, export `.kicad_pcb`, and register `ecad://boards/<id>/*`.
- Follow up with `ecad_design_review`, `ecad_kicad_verify_formal`, `ecad_dfm_audit`, and `ecad_generate_manufacturing_bundle`.
- Use `ecad_import_zener` if translating static `.zen` into `.ato` source.
