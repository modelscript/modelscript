---
name: ecad-layout-tapeout
description: Constructive KiCad PCB authoring, async background jobs with HITL clarification, IDE/KiCad sync & CRDT collab, 3D enclosure generation, supply-chain BOM scrubbing, DFM audit, panelization, fab drawings, and turnkey fab ordering.
---

# ECAD Constructive Layout, HITL Jobs & Manufacturing Tapeout

Use this workflow to build or modify KiCad PCB layouts constructively, orchestrate long-running async layout/synthesis jobs with human-in-the-loop (HITL) clarification, co-design enclosures, and produce fab-ready manufacturing releases.

---

## 1. Constructive PCB Authoring & Auto-Placement/Routing

1. **Part Discovery (`ecad_search_parts`)** — Query distributor catalog parts (`inStockOnly: true`, `jlcpcbBasicOnly: true`, `packageName`) and verified `.ato` hardware blocks.
2. **Board & Outline (`ecad_create_board`, `ecad_set_outline`)** — Create a 2- or 4-layer FR4 `.kicad_pcb` (`widthMm`, `heightMm`, `thicknessMm`, or custom `polygonVertices` for `Edge.Cuts`).
3. **Parts & Nets (`ecad_add_parts`, `ecad_connect_nets`)** — Instantiate footprints (`0402`/`0603`/`0805`, `SOT-23`, `SOIC-8`, `QFN-32`, `USB-C`, `PinHeader_1x04`, `MountingHole_M3`) with `mpn`/`value`, and wire `REF.PIN` net connections.
4. **Placement (`ecad_move_parts`, `ecad_place_parts`)** — Anchor connectors/mounting holes on board edges (`edgeAnchors`, `lockedComponents`) and run simulated-annealing auto-placement (`ecad_place_parts`) until `overlapCount === 0` and `outOfBoundsCount === 0`.
5. **Routing & Copper Pour (`ecad_kicad_autoroute`, `ecad_pour_zones`)** — Run multi-layer PathFinder autorouting (`trackWidthMm`, `viaDiameterMm`, `viaDrillMm`, `clearanceMm`), then pour `GND` (and power planes on 4-layer boards) via `ecad_pour_zones`.
6. **Prompt-to-Board Synthesis (`ecad_synthesize_board`)** — For rapid end-to-end prototyping from a natural-language spec + optional `datasheetTexts`, generate `.kicad_sch`, placed/routed/poured `.kicad_pcb`, BOM, DRC report, optional STEP enclosure, and quote in one pass.

---

## 2. Async Long-Running Jobs & HITL Clarification

When executing multi-stage board synthesis, large autoroutes, or interactive architecture flows:

1. Start the background task with `ecad_start_job`.
2. Poll progress and status with `ecad_get_job`.
3. If the job enters a **waiting-for-clarification** state (e.g. ambiguous connector edge, 2- vs 4-layer stackup, supply-rail voltage choice), inspect the pending question and submit the engineering decision via `ecad_answer_question`.
4. Abort stalled or superseded runs cleanly with `ecad_cancel_job`.

---

## 3. IDE Integration, Local KiCad Sync & Multiplayer Collaboration

- **Open in IDE (`ecad_open_in_ide`):** Open the generated `.kicad_pcb`, `.kicad_sch`, or `.ato` workspace files directly in the user's IDE for visual inspection.
- **Local KiCad Sync (`ecad_local_kicad_sync`):**
  - Preview visual/DRC deltas with `action: "diff_card"` (`beforeSexpr`, `afterSexpr`, `includeDrc: true`).
  - Generate native KiCad ActionPlugin scripts (`action: "plugin_script"`).
  - Manage local project directories safely: `open` → `stage` → `check` → `apply` (or `rollback` on regression) → `export`.
- **CRDT Collaboration (`ecad_pcb_collab`):** Merge concurrent peer edits (`remoteOps`), apply moves, attach pinned board review comments, and record Time Machine snapshots (`snapshotLabel`).

---

## 4. Mechanical Enclosure Co-Design (`ecad_generate_enclosure`)

Generate a parametric 3D STEP enclosure directly from the `.kicad_pcb`:

- Configure `wallThicknessMm`, `xyClearanceMm`, `bottomClearanceMm`, `topHeadroomMm`, `includeLid`, `includeStandoffs`, and `autoPortCutouts: true`.
- Verify `clearanceReport` and inspect `cutouts` alignment for USB-C/headers before freezing the board outline.

---

## 5. Supply-Chain, DFM, Panelization & Fab Tapeout

Execute these gates in order before releasing Gerbers or placing an order:

1. **BOM & Supply-Chain Scrubbing**
   - `supply_chain_scrub_bom` — Check multi-tier stock, lead times, EOL/OOS flags, and qualified alternates at `targetQuantity`.
   - `ecad_kicad_supply_chain` — Enrich `.kicad_pcb` BOM with unit/extended pricing, JLCPCB Basic vs Extended feeder fees, risk flags, and ready-to-upload `jlcpcbBomCsv` / `digikeyBomCsv`.
2. **DFM / DFA / DFT Audit (`ecad_dfm_audit`)**
   - Audit traces, pads, vias, outline, expected nets, and component heights against `"standard"` or `"hdi"` CM rules; resolve all violations (`violationCount === 0`).
3. **Panelization & Drawings**
   - `ecad_kicad_panelize` — Tile `rows × cols` array with `v-score` or `mouse-bites`, breakaway rails, fiducials, and tooling holes.
   - `ecad_kicad_fab_drawing` — Generate IPC-6012 Fabrication Drawing (drill schedule, stackup cross-section) and IPC-A-610 Assembly Drawing SVGs (`Class 2` or `Class 3`).
4. **Manufacturing Bundle & Interchange**
   - `ecad_generate_manufacturing_bundle` (`format: "all"`) — Emit Gerber RS-274X, Excellon drill, IPC-2581C, ODB++ v8.1, and Centroid PnP (`standard`, `jlcpcb`, `macrofab`).
   - `ecad_ipc2581_convert` — Convert between IPC-2581B/C XML, KiCad 8 `.kicad_pcb`, and Specctra `.dsn`.
5. **Quote & Turnkey Order (`ecad_fab_quote`, `ecad_fab_order`)**
   - Compare JLCPCB, PCBWay, and OSH Park pricing/lead-times with `ecad_fab_quote` (`assembleSmt: true` when SMT assembly is needed).
   - Always run `ecad_fab_order` with `dryRun: true` first to validate Gerbers, BOM, CPL, and shipping payload before any live submission.

---

## 6. Failure-Recovery Loops

- **Autorouter Incomplete / Unrouted Nets:** Increase `maxIterations`, decrease `gridStepMm` (e.g. `0.2` or `0.125`), add internal layers (`4`-layer board), or re-run `ecad_place_parts` with higher `componentClearanceMm` to open routing channels.
- **DFM Violations (`ecad_dfm_audit`):** Switch to `"hdi"` only if the target fab supports it; otherwise widen traces/annular rings or run `ecad_kicad_repair`.
- **OOS / EOL / High Extended Feeder Fees:** Swap parts via `ecad_search_parts` (`inStockOnly: true`, `jlcpcbBasicOnly: true`), update footprints/MPNs, and re-run `ecad_kicad_supply_chain`.
- **Enclosure Interference (`clearanceReport`):** Increase `topHeadroomMm` or `xyClearanceMm`, or move tall/edge components via `ecad_move_parts`, then regenerate `ecad_generate_enclosure`.
