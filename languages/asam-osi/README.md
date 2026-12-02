<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# @modelscript/asam-osi

**Maturity:** Alpha · **Extensions:** `.osi`, `.osi.json`

ASAM Open Simulation Interface (OSI 3.x) zero-dependency protobuf & JSON parser, deterministic serializer (`GroundTruth`, `TrafficUpdate`, `SensorView`, 4-byte LE length-prefixed `.osi` trace), ISO 8859/8855 semantic linter (`M9751`–`M9760`), bidirectional ASAM OpenSCENARIO bridge, and linear-memory `DAEBuilder` lowering for ModelScript.

## Features

- **Zero-Dependency Protobuf Codec (`osi-protobuf`)**: Encodes and decodes ASAM OSI 3.x `GroundTruth`, `TrafficUpdate`, and 4-byte little-endian length-prefixed `.osi` trace streams.
- **JSON & Binary Trace Parser (`parseOsi`)**: Auto-detects binary `.osi` traces and `.osi.json` documents.
- **Linter (`lintOsi`)**: Diagnostics `M9751`–`M9760` checking protobuf/JSON validity, OSI `version` & `timestamp`, `hostVehicleId` presence, duplicate object IDs, frame timestamp monotonicity, NaN/Inf kinematics, positive bounding box dimensions, ISO 8855 orientation bounds `[-2*PI, 2*PI]`, lane ID references, and empty traces.
- **OpenSCENARIO Bridge (`osiTraceToOpenScenario` / `openScenarioResultToOsiTrace`)**: Round-trips between ASAM OSI traces and `@modelscript/openscenario` `.xosc` simulations.
- **DAE Lowering (`lowerOsiToDae`)**: Lowers OSI host/moving object kinematics into linear-memory `DAEBuilder`.

## License

AGPL-3.0-or-later
