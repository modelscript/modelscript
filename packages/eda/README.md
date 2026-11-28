<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# `@modelscript/eda`

Unified Digital EDA intermediate representation, logic synthesis, placement and routing, static timing analysis, formal verification, physical signoff, waveform simulation, and diagram generation for Verilog, VHDL, and EDIF.

## Capabilities

- **HDL / Netlist IR (`./ir`)**: Extract structured RTL and gate-level IR from Verilog, VHDL, and EDIF sources.
- **Synthesis (`./synth`)**: AIG construction and technology-mapped gate synthesis.
- **Physical Design & Tapeout (`./pnr`, `./backends`)**: Floorplanning, electrostatic placement, clock tree synthesis, routing, standard-cell library integration, GDSII/CAD overlays, and LibreLane backend execution.
- **Industry Formats (`./formats`)**: Parsers and emitters for LEF/DEF, Liberty (`.lib`), SDC constraints, and SPEF parasitics.
- **Timing & Formal (`./sta`, `./formal`)**: Affine static timing analysis, feasibility checks, logic equivalence checking (LEC), and IC3/PDR FSM verification.
- **Signoff (`./signoff`)**: LVS/DRC checks, electro-thermal analysis, statistical yield UQ, and tapeout certification.
- **Simulation & Diagrams (`./waveform`, `./diagrams`, `./cosim`)**: 4-state VCD/STL waveform simulation, mixed-signal co-simulation, and 2D schematic/FSM diagram builders.
