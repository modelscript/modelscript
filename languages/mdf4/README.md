<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# @modelscript/mdf4

**Maturity:** Alpha · **Extensions:** `.mf4`, `.mdf`

ASAM MDF4 (Measurement Data Format 4.x) binary parser, deterministic writer (`##DT` and zlib-compressed `##DZ`), semantic linter (`M9651`–`M9660`), CAN bus trace decoder (via `@modelscript/can-dbc`), `TrajectoryTrace` / `StlMonitor` bridge, and linear-memory `DAEBuilder` lowering for ModelScript.

## Features

- **Binary Parser (`parseMdf4`)**: Pure TypeScript ASAM MDF 4.x parser supporting `##ID`, `##HD`, `##DG`, `##CG`, `##CN`, `##TX`, `##CC` (identity, linear, rational, table), `##DT`, `##DZ` (zlib-compressed via `node:zlib`), `##DL`, and `##HL`. Records structural errors in `doc.parseErrors` for linter reporting (`M9651`, `M9652`, `M9657`).
- **Deterministic Writer (`writeMdf4`)**: ASAM MDF 4.10 binary serializer supporting both uncompressed `##DT` and zlib-compressed `##DZ` blocks.
- **Linter (`lintMdf4`)**: Diagnostics `M9651`–`M9660` validating magic headers, truncated links, master time channels, monotonicity, duplicate channel names, record bit boundaries, conversion blocks, NaN/Inf samples, sampling jitter, and empty channel groups.
- **CAN-in-MDF4 & STL Integration**: `decodeCanBusFromMdf4` decodes raw CAN bus logs (`CAN_DataFrame.ID` + `CAN_DataFrame.DataBytes`) with `@modelscript/can-dbc` into `@modelscript/runtime` `TrajectoryTrace` objects compatible with `StlMonitor.evaluate`.
- **DAE Lowering (`lowerMdf4ToDae`)**: Lowers MDF4 measurement channels into linear-memory `DAEBuilder`.

## License

AGPL-3.0-or-later
