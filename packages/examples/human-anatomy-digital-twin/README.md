# Whole-Body Human Anatomy & Physiology Digital Twin

End-to-end reference workspace demonstrating how ModelScript unifies **FMA/Uberon OWL 2 + SHACL anatomical semantics** (`@modelscript/ontology`), **3D organ-system layers & medical coordinate-frame alignment** (`@modelscript/cad-viewer`), **whole-body coupled physiology** (`Modelica`), **musculoskeletal rigid-body & Hill muscle dynamics** (`OpenSim`), **soft-tissue cardiac finite-element biomechanics** (`FEBio`), **cellular electrophysiology** (`CellML`), and **COMBINE OMEX archive packaging** (`@modelscript/exchange`).

---

## Linked Domain Artifacts

| File                                                                       | Standard / Domain            | Role in the Human Digital Twin                                                                                                                                                       |
| :------------------------------------------------------------------------- | :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`whole_body_physiology.mo`](./whole_body_physiology.mo)                   | Modelica (`.mo`)             | Coupled systemic Windkessel hemodynamics (`P_art`, `CO`), respiratory oxygenation (`PaO2`, `SpO2`), and core-shell thermoregulation (`T_core`) annotated with FMA IDs.               |
| [`full_body_musculoskeletal.osim`](./full_body_musculoskeletal.osim)       | OpenSim 4.x (`.osim`)        | Axial & lower-limb musculoskeletal model (`pelvis`, `torso`, `femur_r`, `tibia_r`, `rect_fem_r`, `bicep_fem_lh_r`) in the ISB/OpenSim frame.                                         |
| [`heart_myocardium.feb`](./heart_myocardium.feb)                           | FEBio 4.0 (`.feb`)           | Hyperelastic Mooney-Rivlin ventricular myocardium (`FMA:7088`) under intraventricular pressure load.                                                                                 |
| [`cardiac_myocyte.cellml`](./cardiac_myocyte.cellml)                       | CellML 1.1 (`.cellml`)       | Ventricular cardiac myocyte transmembrane potential (`V_m`) stimulation model.                                                                                                       |
| [`manifest.xml`](./manifest.xml)                                           | COMBINE OMEX Manifest        | Standard COMBINE archive manifest indexing all four domain models.                                                                                                                   |
| [`verify-human-anatomy-twin.test.ts`](./verify-human-anatomy-twin.test.ts) | `node:test` E2E Verification | End-to-end verification across `@modelscript/ontology`, `@modelscript/opensim`, `@modelscript/febio`, `@modelscript/cellml`, `@modelscript/exchange`, and `@modelscript/cad-viewer`. |

---

## Coordinate-Frame Convention

All spatial coordinates are bridged deterministically via `transformAnatomicalPoint` in `@modelscript/cad-viewer/anatomy-atlas`:

- **RAS** (NIfTI / neuroimaging): `+X` Right, `+Y` Anterior, `+Z` Superior
- **LPS** (DICOM / DICOM-RT / BodyParts3D): `+X` Left, `+Y` Posterior, `+Z` Superior
- **ISB / OpenSim**: `+X` Anterior, `+Y` Superior, `+Z` Right
- **Three.js** (`CadViewer`, right-handed facing viewer): `+X` Left, `+Y` Superior (Up), `+Z` Anterior

---

## Running the Verification Suite

From the repository root:

```bash
timeout 60 npx tsx --test packages/examples/human-anatomy-digital-twin/verify-human-anatomy-twin.test.ts
```
