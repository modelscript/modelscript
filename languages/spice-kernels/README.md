# `@modelscript/spice-kernels` — NASA JPL SPICE Text Kernels

Support for **NASA JPL SPICE Text Kernels** (1980s, Jet Propulsion Laboratory Navigation and Ancillary Information Facility — NAIF).

## Historical & Technical Overview

Developed at NASA's Jet Propulsion Laboratory in the 1980s for deep-space planetary exploration missions (Voyager, Galileo, Cassini, Mars rovers, and modern spacecraft), the **SPICE** (Spacecraft, Planet, Instrument, C-matrix, Events) ancillary information system encodes human-readable engineering constants, reference frames, leapseconds, instrument geometries, spacecraft clock correlations, and kernel manifests in **SPICE Text Kernels**.

### Supported Kernel Types & File Extensions

| Extension | Header     | Kernel Type                | Purpose                                                                                                       |
| :-------- | :--------- | :------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `.tf`     | `KPL/FK`   | Frame Kernel               | Reference frame IDs, classes, centers, and constant-offset rotations (`FRAME_*`, `TKFRAME_*`)                 |
| `.tpc`    | `KPL/PCK`  | Planetary Constants Kernel | Triaxial ellipsoid radii, gravitational parameters `GM`, zonal harmonics `J2`, and spin models (`BODY<id>_*`) |
| `.tls`    | `KPL/LSK`  | Leapseconds Kernel         | TAI–UTC leapsecond schedule and relativistic `DELTET/*` time conversion constants                             |
| `.tm`     | `KPL/MK`   | Meta-Kernel                | Path symbols (`PATH_VALUES`, `PATH_SYMBOLS`) and `KERNELS_TO_LOAD` mission manifests                          |
| `.ti`     | `KPL/IK`   | Instrument Kernel          | Sensor field-of-view boresights, boundary vectors, and focal parameters (`INS<id>_*`)                         |
| `.tsc`    | `KPL/SCLK` | Spacecraft Clock Kernel    | Onboard SCLK-to-ET correlation coefficients (`SCLK01_*`)                                                      |

### Format & Lowering Architecture

- **Section Markers:** Descriptive prose alternates with kernel pool data blocks delimited by `\begindata` and `\begintext`.
- **Pool Assignments:** `KEY = VALUE` replaces a kernel pool variable; `KEY += VALUE` appends elements. Scalar and parenthesized vector values support integers, IEEE/Fortran `D`-exponent reals, single-quoted strings, and `@` UTC/TDB epochs.
- **DAE Lowering:** Lowers scalar and vector planetary constants (e.g. `BODY399_GM`, `BODY399_RADII`, `BODY399_J2`, `DELTET/DELTA_T_A`) and frame definitions directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena, synthesizing orbital/rotational equations of motion where planetary constants are present.
