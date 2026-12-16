# @modelscript/nexus

**Maturity:** Pre-Alpha · **Extensions:** `.fcs`, `.nx`, `.dat`

Halliburton Nexus coupled surface–subsurface reservoir simulation package for ModelScript. Supports `.fcs` master control files and structured ASCII decks (`RUNCONTROL`, `GRID`, `WELLSPEC`, `NODES`, `CONNS`, `WELLHEAD`, `CONSTRAINTS`, `TIME`), network topology linting (`M9501`–`M9510`), coupled reservoir + surface nodal pressure solver (`solveCoupledNexus`), `DAEBuilder` lowering, Modelica 3.x projection, LSP services, and TGG bridges to `@modelscript/olga` and `@modelscript/modelica`.
