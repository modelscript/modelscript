---
name: atopile-language
description: Canonical atopile (.ato) code-first hardware capture, Zener (.zen) import, KiCad-to-atopile reverse extraction, MNA DAE & tolerance verification, and incremental PCB ECO compilation.
---

# Atopile (`.ato`) & Code-First Schematic Capture

Use this workflow when authoring, validating, importing, or incrementally updating code-first hardware designs in `.ato` or `.zen` and compiling them to KiCad schematics and PCBs.

---

## 1. Canonical `.ato` Syntax Reference

Always follow the exact `@modelscript/atopile` grammar so files parse and elaborate without diagnostics:

```ato
from "interfaces.ato" import Power, I2C

component LDO_3V3:
    pin vin
    pin gnd
    pin vout

module PowerStage3V3:
    signal vbus_5v
    signal v3v3
    signal gnd

    u_reg = new LDO_3V3
    c_in = new Capacitor
    c_out = new Capacitor
    r_fb_top = new Resistor
    r_fb_bot = new Resistor

    u_reg.footprint = "SOT-223"
    u_reg.mpn = "AMS1117-3.3"
    c_in.capacitance = 10uF +/- 10%
    c_in.footprint = "0805"
    c_out.capacitance = 22uF +/- 10%
    c_out.footprint = "0805"
    r_fb_top.resistance = 10kohm +/- 1%
    r_fb_bot.resistance = 10kohm +/- 1%

    # Direct net wiring (~) and series bridged wiring (~>)
    u_reg.vin ~ vbus_5v
    u_reg.vout ~ v3v3
    u_reg.gnd ~ gnd
    vbus_5v ~> c_in ~> gnd
    v3v3 ~> c_out ~> gnd

    # Worst-case tolerance & operating assertions
    assert r_fb_top.resistance within 10kohm +/- 2%
    assert c_out.capacitance >= 10uF
```

### Syntax Rules

- **Blocks:** `module Name:`, `component Name:`, `interface Name:`, optionally `module Child from Base:`.
- **Signals & Pins:** `signal <name>` inside modules/interfaces; `pin <number_or_name>` inside components.
- **Instantiation:** `ref = new Type` (or arrays `r_pu = new Resistor[2]`).
- **Wiring:** `a ~ b` ties nets/pins directly; `a ~> comp ~> b` wires a two-pin passive in series between `a` and `b`.
- **Values & Tolerances:** `<qty><unit> +/- <tol>%` or `<min><unit> to <max><unit>`.
- **Assertions:** `assert <qualified_ref> within|<=|>=|<|>|== <PhysicalValue>`.

---

## 2. Core Workflow

1. **Discover Verified Building Blocks**
   - Query reusable verified `.ato` modules (e.g. `usb_c_power_5v`, `ldo_3v3_ams1117`) with `ecad_search_parts` (`category: "blocks"`).
2. **Analyze & Verify MNA DAE Balance**
   - Run `ecad_atopile_analyze` on the `.ato` source (with optional `entryModule`).
   - Confirm zero parse/lint diagnostics, inspect worst-case `assert` checks, review elaborated `netlist` and `bom`, and verify `dae` (`nodeCount`, `loweredComponentCount`, `varCount === eqCount` balance).
3. **Compile to Placed & Routed PCB**
   - Call `ecad_atopile_to_pcb` with `atoSource` (or `blockId`), target `boardWidthMm`/`boardHeightMm`, `clearanceMm`, and `autoroute: true`.
   - Inspect `drcReport.passed`, `placementReport.overlapCount`, and `routeReport`.
4. **Apply Incremental ECOs to Existing Boards**
   - When modifying an already-placed `.kicad_pcb`, use `ecad_atopile_incremental_eco` (`previousKicadSexpr` + updated `atoSource`) rather than regenerating from scratch. This preserves existing placements and routed traces while placing/routing only new or changed nets and outputting updated `kicadSexpr` and `kicadSch`.
5. **Import `.zen` or Reverse-Extract Existing KiCad Boards**
   - Import Zener (`.zen`) schematics into the canonical ModelScript/atopile flow with `ecad_import_zener`.
   - Reverse-engineer an existing `.kicad_pcb` / `.kicad_sch` into modular `.ato` source with `ecad_kicad_to_atopile` before refactoring or adding assertions.

---

## 3. Tool Checklist

- [ ] `ecad_atopile_analyze` — zero lint diagnostics, `assert` bounds pass, BOM MPN/footprint complete, MNA DAE balanced.
- [ ] `ecad_atopile_to_pcb` — initial board compiled with `overlapCount === 0` and `drcReport.passed === true`.
- [ ] `ecad_atopile_incremental_eco` — ECO applied cleanly without disturbing locked placements/routes.
- [ ] `ecad_kicad_to_atopile` — reverse-extracted `.ato` re-elaborates cleanly via `ecad_atopile_analyze`.
- [ ] `ecad_import_zener` — `.zen` circuit converted and verified with `ecad_atopile_analyze`.

---

## 4. Failure-Recovery Loops

- **Assertion Failure (`assert ... within ...`):** Adjust component tolerance (`+/- 1%` instead of `+/- 5%`) or nominal value, then re-run `ecad_atopile_analyze`.
- **Missing Footprint or MPN in BOM:** Call `ecad_search_parts` (`jlcpcbBasicOnly: true`, `inStockOnly: true`) and assign `<inst>.footprint` and `<inst>.mpn`.
- **Floating Pins / Unconnected Nets:** Check `netlist` output from `ecad_atopile_analyze` for single-pin nets; wire explicit `~` or `~>` connections or terminate unused pins deliberately.
- **ECO Routing Congestion:** If `ecad_atopile_incremental_eco` reports unrouted nets, expand board outline (`ecad_set_outline`) or adjust placement (`ecad_place_parts`) and re-run `ecad_kicad_autoroute`.
