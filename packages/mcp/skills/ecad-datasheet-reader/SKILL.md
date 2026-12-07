---
name: ecad-datasheet-reader
description: Structured PDF and text IC datasheet extraction, verifying pin roles, absolute maximum voltage ratings, page citations, decoupling capacitor networks, and I2C/open-drain pull-up rules.
---

# ECAD Datasheet Reader & Electrical Constraint Extraction

Use this workflow before creating schematics, `.ato` component definitions, or PCB footprints for any IC, sensor, regulator, or connector. Never guess pin numbers or voltage limits from memory.

---

## 1. Ingestion & Structured Extraction

1. **PDF Datasheets (`ecad_scan_datasheet_pdf`)**
   - Pass the PDF path/payload and target part number or package variant to `ecad_scan_datasheet_pdf`.
   - Extract pinout tables, package mechanical dimensions, recommended operating conditions, absolute maximum ratings, and reference application circuits with **explicit page citations**.
2. **Text / Excerpt Datasheets (`ecad_parse_datasheet`)**
   - When working from pasted pinout tables or specification text, call `ecad_parse_datasheet` (`datasheetText`) to extract `mpn`, `footprint`, supply voltage range, structured pin roles, and recommended decoupling/pull-up passives.

---

## 2. Mandatory Electrical Verification Checklist

Before emitting `.ato` modules or wiring KiCad nets, verify every item below against the extracted datasheet and page citations:

### A. Pin Roles & Package Variant Match

- Confirm the pinout table matches the **exact ordering package code** (e.g., `QFN-32` vs `LQFP-48` vs `SOT-23-5`). Exposed thermal pads (`EP` / `GND_PAD`) must be mapped explicitly to `GND` (or specified substrate bias).
- Classify every pin role accurately: `power_in`, `power_out`, `ground`, `io`, `clock`, `i2c_sda`, `i2c_scl`, `spi`, `uart`, `adc`, `reset_n`, `boot`, `nc`.
- Verify active-low polarity (`RESET_N`, `CS_N`, `EN`) so pull-ups/pull-downs do not lock the IC in reset or bootloader mode.

### B. Absolute Maximum & Logic-Level Margins

- Check `Abs Max` vs `Recommended Operating` for every rail (`VDD`, `VBAT`, `VIO`, `VBUS`).
- Enforce a minimum **20% voltage derating** on capacitors (e.g. 10V/16V-rated MLCC on 5V rails; 25V+ on 12V rails) and check IO tolerance (do **not** drive non-5V-tolerant 3.3V GPIO pins with 5V signals without a level shifter).
- Record exact datasheet **page numbers / table IDs** for every critical rating in design notes or review artifacts.

### C. Decoupling & Power Integrity Rules

- Place a `100nF` high-frequency MLCC bypass capacitor on **every** `VDD`/`AVDD`/`VDDIO` pin pair (`vdd ~> c_hf ~> gnd`), positioned as close to the IC pin as possible.
- Add bulk capacitance (`4.7uF`–`22uF`) at regulator inputs/outputs and per IC domain as specified in the datasheet's _Power Supply Recommendations_ section.
- Separate or filter `AVDD` / `VDDA` from noisy digital rails (`ferrite bead` + `100nF`/`1uF`) when specified.

### D. I2C, Open-Drain & Strap Pin Rules

- **I2C (`SDA` / `SCL`):** Open-drain buses require pull-up resistors (`2.2kΩ`–`4.7kΩ` for 400kHz Fast Mode; `10kΩ` for 100kHz Standard Mode) tied to the bus `VDDIO` rail—**only one** pull-up pair per bus segment.
- **Strap / Boot / Enable Pins:** Wire explicit pull-up or pull-down resistors (`10kΩ`) per datasheet _Boot Configuration_ tables; never leave `EN`, `BOOT0`, or `RESET_N` floating.

---

## 3. Failure-Recovery Loops

- **Missing Page Citation or Ambiguous Pin Function:** Re-run `ecad_scan_datasheet_pdf` targeting the specific pin-configuration or electrical-characteristics page range; if still ambiguous, pause via `ecad_start_job` / HITL question rather than guessing pinouts.
- **Conflicting Package Pinouts:** Cross-check `footprint` pad count against extracted pin count; reject mismatched footprints before running `ecad_add_parts` or `ecad_atopile_to_pcb`.
- **Missing Passives in Draft Netlist:** Run `ecad_parse_datasheet` output recommendations against the elaborated BOM (`ecad_atopile_analyze`) and inject missing decoupling or I2C pull-up resistors before layout.
