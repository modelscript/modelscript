<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# @modelscript/mcap

**Maturity:** Alpha · **Extensions:** `.mcap`

MCAP / ROS 2 bag binary log reader, deterministic writer (direct and zlib-compressed chunks), little-endian ROS 2 CDR codec, semantic linter (`M9701`–`M9710`), `TrajectoryTrace` / `StlMonitor` bridge, ASAM OpenSCENARIO `.xosc` scenario mining, and linear-memory `DAEBuilder` lowering for ModelScript.

## Features

- **Binary Parser (`parseMcap`)**: Pure TypeScript MCAP v0 reader supporting `Header`, `Footer`, `Schema`, `Channel`, `Message`, `Chunk` (uncompressed and `zlib`/`gzip` via `node:zlib`), `Statistics`, and `DataEnd`. Records structural errors in `doc.parseErrors` (`M9701`, `M9702`, `M9703`).
- **Deterministic Writer (`writeMcap`)**: Pure TypeScript MCAP v0 serializer supporting direct records and zlib-compressed chunks.
- **ROS 2 CDR Codec (`cdr-codec`)**: Little-endian CDR encoder/decoder for `std_msgs/msg/Float64`, `geometry_msgs/msg/Twist`, `geometry_msgs/msg/PoseStamped`, and `nav_msgs/msg/Odometry`, with JSON payload fallback.
- **Linter (`lintMcap`)**: Diagnostics `M9701`–`M9710` validating magic headers/footers, truncated records, chunk compression, channel/schema references, per-channel `logTime` monotonicity, clock skew, sequence/sampling dropout gaps, NaN/Inf payload fields, and empty recordings.
- **STL & Scenario Mining**: `extractTrajectoryTrace` produces `@modelscript/runtime` `TrajectoryTrace` objects for `StlMonitor`; `extractScenarioFromMcap` mines ego and surrounding actor trajectories into ASAM OpenSCENARIO `.xosc`.
- **DAE Lowering (`lowerMcapToDae`)**: Lowers MCAP numeric/pose topics into linear-memory `DAEBuilder`.

## License

AGPL-3.0-or-later
