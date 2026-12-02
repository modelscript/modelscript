<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# @modelscript/can-dbc

**Maturity:** Alpha · **Extensions:** `.dbc`

Vector CAN / CAN-FD Signal Database (`.dbc`) compiler, binary frame codec, semantic linter (`M9601`–`M9610`), linear-memory `DAEBuilder` lowering, and AUTOSAR ARXML / Modelica projections for ModelScript.

## Features

- **DBC Parser (`parseDbc`)**: Parses `VERSION`, `NS_`, `BS_`, `BU_`, `BO_`, `SG_`, `CM_`, `BA_DEF_`, `BA_DEF_DEF_`, `BA_`, and `VAL_` sections, including extended 29-bit CAN IDs (`0x80000000` flag) and multiplexed signals (`M` / `m<N>`).
- **Binary Frame Codec (`encodeCanFrame` / `decodeCanFrame`)**: Full 1–64 bit Intel (LSB0) and Motorola (MSB0 Vector forward) packing/unpacking, two's-complement signed extraction, linear scaling (`phys = raw * factor + offset`), and multiplexer switching.
- **Linter (`lintDbc`)**: Diagnostics `M9601`–`M9610` covering duplicate message IDs, Intel/Motorola bit-range overlaps, DLC bounds, unknown ECU nodes, physical range inversions, invalid scaling/bit lengths, duplicate signal names, missing multiplexer switches, and CAN bus utilization warnings.
- **DAE Arena Lowering (`lowerDbcToDae`)**: Lowers CAN signals and scaling equations directly into `@modelscript/runtime`'s `DAEBuilder`.
- **Projections**: Export to AUTOSAR `.arxml` (`I-SIGNAL-I-PDU` / `I-SIGNAL`) and Modelica 3.x signal-bus models.

## Quick Start

```typescript
import { parseDbc, encodeCanFrame, decodeCanFrame, lintDbc, lowerDbcToDae } from "@modelscript/can-dbc";

const doc = parseDbc(dbcText);
const diagnostics = lintDbc(doc);
const frame = encodeCanFrame(doc, 0x100, { EngineSpeed: 2500 });
const decoded = decodeCanFrame(doc, 0x100, frame);
const dae = lowerDbcToDae(doc);
```

## License

AGPL-3.0-or-later
