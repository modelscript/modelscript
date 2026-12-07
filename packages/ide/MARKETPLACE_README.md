# ModelScript — Polyglot Systems Engineering & Simulation IDE

[![VS Marketplace](https://img.shields.io/visual-studio-marketplace/v/modelscript.modelscript?label=VS%20Marketplace&logo=visualstudiocode)](https://marketplace.visualstudio.com/items?itemName=modelscript.modelscript)
[![Open VSX](https://img.shields.io/open-vsx/v/modelscript/modelscript?label=Open%20VSX&logo=eclipseide)](https://open-vsx.org/extension/modelscript/modelscript)
[![Website](https://img.shields.io/badge/docs-modelscript.org-blue)](https://modelscript.org)

**ModelScript** is a WebAssembly-powered, polyglot systems engineering, physics simulation, CAD/CAE, and formal verification IDE for **VS Code Desktop** and **VS Code for the Web**. It provides native incremental parsing, semantic diagnostics, interactive 2D/3D schematics, numerical solvers, and a unified digital thread across **223 engineering formats (250+ languages)** — with zero external compiler setup required.

> **Marketplace Slim vs. Full Offline VSIX:** The standard Marketplace release bundles the core Modelica and SysML v2 WebAssembly parsers offline and downloads additional language-specific WebAssembly parsers and standard libraries on demand from `https://modelscript.net` (verified via SHA-256) and caches them locally. For completely air-gapped or offline environments, download the full offline `-full.vsix` bundle from [GitHub Releases](https://github.com/modelscript/modelscript/releases) (or enable `modelscript.network.airgapped`).

---

## Key Capabilities

### 1. Polyglot Language Intelligence (223 Engineering Formats / 250+ Languages)

Powered by native WebAssembly GLR incremental parsers and a memoized semantic query engine:

- **Systems Engineering & Ontologies**: Modelica, SysML v2 / KerML, ModelScript, SSP, ReqIF, NIST OSCAL, OWL 2, SPARQL, MagicDraw, AMPL, CSV.
- **Power Grids, RF & Electronics**: PSCAD, PSS/E, CIM / CGMES, OpenDSS, DIgSILENT PowerFactory, GE PSLF, OCPP, OpenADR, SPICE, KiCad, atopile, Verilog-A, IBIS, Touchstone, Optical Transport, RAN, Fiber OSP, MATPOWER, COMTRADE, IEC 61850 SCL, ATP, DNP3.
- **Fluids, Process, Subsurface & Nuclear**: OLGA, PipelineStudio, Aspen Plus, ECLIPSE, EPANET, SWMM, RELAP5, EnergyPlus, HEC-RAS, TOUGH, MODFLOW, LandGEM, HEC-HMS, WaterML.
- **Multibody, Automotive, Robotics & Rail**: ADAMS, SIMPACK, GENSYS, GT-SUITE, SIMA, URDF, OpenDRIVE, OpenSCENARIO, AUTOSAR, GTFS, PLCopen, AutomationML.
- **Aerospace & Controls**: Simulink, EASY5, JSBSim, ROCETS, CCSDS.
- **3D CAD, Metrology & Continuum Physics**: STEP (AP203/AP214/AP242), ISO 23952 QIF, OpenSCAD, OpenUSD, CalculiX / Abaqus FEA, SU2 CFD, STL, OBJ, IGES, DXF, G-Code.
- **Chemistry, Systems Biology & Medical**: SBML, Antimony, Cantera, SMILES, NMTRAN, NMODL, SBOL, BioNetGen, SED-ML, PDB / mmCIF, GenBank, PHREEQC, OpenSim, DICOM-RT, CellML, FEBio, NIfTI, TOPAS, 3MF, OpenIGTLink.
- **Heritage Simulation, HDL & Telemetry**: VHDL, Verilog, Lustre, Esterel, ACSL, GPSS, MCNP, SCALE, ENDF-6, NetCDF, GRIB, FITS, SEG-Y, RINEX, ARINC 429, NMEA 0183, JCAMP-DX, and more.

### 2. Interactive Visual Diagrams, 3D CAD & Domain Viewers

- **Bi-Directional 2D Diagram & Schematic Editor**: Inspect and edit Modelica, SysML v2, PSCAD, SSP, OWL 2, and polyglot block diagrams with automatic layout and live source synchronization.
- **3D CAD, Multibody & Field Viewport**: Hardware-accelerated 3D visualization for `.step`/`.stp`, `.scad`, `.stl`, `.obj`, `.gcode`/`.nc` toolpaths, FEA/CFD mesh overlays, and multibody kinematic playback.
- **Polyglot Spatial Canvas (`.mscanvas`) & 3D/VR Stage**: Infinite spatial engineering canvas for multi-model architecture boards and WebXR stage handoff.
- **Specialized Domain Studios**: Dedicated visualizers for FMU archives (`.fmu`), SSP topologies (`.ssp`), PSCAD waveforms (`.psout`), SysML Requirements Matrices & Element Tables, well-log / tabular plots (`.las`, `.csv`), molecular structures (`.pdb`, `.cif`), electrophysiology (`.mod`, `.nwb`), Tokamak equilibria (`.eqdsk`), FITS astronomy (`.fits`), seismic reflection (`.segy`), climate grids (`.nc`, `.cdl`), and optical ray-tracing.

### 3. Real-Time Simulation & Equation-Level Debugger

- **Built-in Numerical Solvers**: Flatten and simulate Modelica, Bond Graph, SPICE, and DAE models directly inside VS Code via WebAssembly SUNDIALS (CVODE/IDA), BDF, DOPRI5, and optional native N-API acceleration on Desktop (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`).
- **Simulation Oscilloscope & Analysis**: Interactive multi-axis time-series plots, FFT spectra, phase portraits, BLT structural incidence matrices, parameter calibration, surrogate modeling, and Monte Carlo uncertainty quantification.
- **DAP Simulation Debugger (`type: "modelscript"`)**: Set breakpoints on equations and zero-crossing events, step through integrator time steps, and inspect states, derivatives, algebraic variables, and solver telemetry.
- **FMI 2.0 / 3.0 Co-Simulation**: Inspect FMUs and run multi-FMU co-simulation scenarios.

### 4. Formal Verification & Multi-Domain Digital Thread

- **Safety & Contract Verification**: Bounded model checking, k-induction, IC3/PDR, zonotope reachability flowpipes, Signal Temporal Logic (STL) robustness, and Assume/Guarantee contract hierarchies.
- **Cross-Domain Digital Thread**: Trace parameters, requirements, and Triple Graph Grammar (TGG) correspondences across SysML v2, Modelica, CAD, and FEA/CFD artifacts.
- **Bundled Standard Libraries**: Includes Modelica Standard Library (MSL v4.1.0), SysML v2 Standard Library, OpenIPSL v3.1.0, and SPICE Standard behavioral models via the virtual `modelica://` filesystem and Libraries explorer.

### 5. Interactive Engineering Notebooks (`.monb`)

Mix Markdown documentation (with math rendering) and executable Modelica / polyglot code cells with inline interactive diagram and JSON/plot outputs.

### 6. AI Engineering Copilot & Language Model Tools

Integrates with VS Code Chat (`@modelscript`) and Language Model Tools for compiler-verified model synthesis, flattening, simulation, and diagnostics, with support for local and cloud inference endpoints.

---

## Quick Start

1. **Install the extension** from the VS Code Marketplace or Open VSX.
2. **Open any supported engineering file** (e.g., `.mo`, `.sysml`, `.step`, `.scad`, `.sp`, `.pscx`, `.inp`, `.monb`) to activate syntax highlighting, diagnostics, CodeLens actions, and outline navigation.
3. **Run a simulation or open a visual diagram**:
   - Click the inline **`Simulate`** CodeLens above a Modelica `model`, or use the **`ModelScript: Open Diagram`** button in the editor title bar.
   - Open the **ModelScript** Activity Bar icon to browse bundled standard libraries (MSL, SysML v2, OpenIPSL, SPICE), run experiments, inspect verification gates, or launch the Dynamic-m Training Studio.
4. **Configure language maturity tiers** via **`ModelScript: Configure Languages & Maturity Tiers...`** in the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) to enable Beta, Alpha, or Experimental dialects.

---

## Requirements

- **VS Code**: Version `1.90.0` or newer (Desktop or VS Code for the Web).
- **Platform Targets**:
  - **Desktop** (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`): Bundles the native C/C++/N-API solver addon with automatic WebAssembly fallback.
  - **Web** (`web`): Pure WebAssembly build compatible with `vscode.dev`, `github.dev`, and browser-based VS Code environments.

---

## Documentation & Support

- **Documentation**: [https://modelscript.org](https://modelscript.org)
- **Source & Releases**: [https://github.com/modelscript/modelscript](https://github.com/modelscript/modelscript)
- **Issue Tracker**: [https://github.com/modelscript/modelscript/issues](https://github.com/modelscript/modelscript/issues)
- **Discussions & Q&A**: [https://github.com/modelscript/modelscript/discussions](https://github.com/modelscript/modelscript/discussions)

---

## License

Licensed under the **GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)**. See `LICENSE.md` for full terms.
