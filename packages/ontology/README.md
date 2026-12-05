# `@modelscript/ontology`

Standalone WebAssembly-backed OWL 2 RL/EL/QL/DL ontology store and reasoning engine for ModelScript:

- **Ontology Store & Reasoner**: `WasmOntologyStore`, `OntologyBuilder`, `TableauReasoner`, and `WasmOntologyReasoner` supporting TBox/ABox absorption, incremental retractions, and parallel worker-thread saturation (`ParallelReasoner`).
- **Querying & Validation**: SPARQL Basic Graph Pattern (`bgp-engine`), DL Query (`dl-query`), SHACL constraint validator (`shacl-validator`), and SWRL rule engine (`swrl-engine`).
- **Semantic Alignment & Storage**: BFO/IOF vocabulary (`bfo_vocabulary`), polyglot symbol projection (`SemanticAxiomProjector`), and paged B-tree storage (`PagedOntologyStore`).
