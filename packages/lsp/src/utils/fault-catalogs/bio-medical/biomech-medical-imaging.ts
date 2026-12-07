// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * Biomechanics, medical imaging, radiotherapy, and surgical fault catalogs.
 */
export const BIOMECH_MEDICAL_IMAGING_FAULTS: Record<string, readonly FaultDefinition[]> = {
  opensim: [
    {
      id: "dangling-socket-frame",
      title: "Joint socket references missing body frame",
      description: "WeldJoint socket_parent_frame targets undeclared frame missing_scapula (OSIM-JOINT)",
      category: "topology",
      code: "OSIM-JOINT",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /PinJoint[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/JointSet>)/,
        snippet:
          '        <WeldJoint name="fault_weld">\n          <socket_parent_frame>missing_scapula</socket_parent_frame>\n          <socket_child_frame>humerus</socket_child_frame>\n        </WeldJoint>\n      ',
      },
    },
    {
      id: "negative-muscle-force",
      title: "Negative muscle max_isometric_force",
      description: "Thelen2003Muscle max_isometric_force must be strictly positive (OSIM-FORCE)",
      category: "physics",
      code: "OSIM-FORCE",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /Thelen2003Muscle[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/ForceSet>)/,
        snippet:
          '        <Thelen2003Muscle name="fault_triceps">\n          <max_isometric_force>-450.0</max_isometric_force>\n          <optimal_fiber_length>0.12</optimal_fiber_length>\n        </Thelen2003Muscle>\n      ',
      },
    },
    {
      id: "negative-body-mass",
      title: "Negative rigid body mass",
      description: "Body fault_hand declares non-physical negative mass -0.5 kg (OSIM-MASS)",
      category: "physics",
      code: "OSIM-MASS",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /humerus[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/BodySet>)/,
        snippet: '        <Body name="fault_hand"><mass>-0.5</mass></Body>\n      ',
      },
    },
    {
      id: "unclosed-osim-tag",
      title: "Duplicate OpenSim rigid body name",
      description: "Redeclares existing body humerus_r in BodySet (M9110)",
      category: "semantic",
      code: "M9110",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /humerus[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/BodySet>)/,
        snippet: '        <Body name="humerus_r"><mass>1.0</mass></Body>\n      ',
      },
    },
  ],

  "dicom-rt": [
    {
      id: "dangling-roi-reference",
      title: "Mismatched RTSTRUCT FrameOfReferenceUID",
      description: "structFrameOfReferenceUid does not match plan FrameOfReferenceUID (M9208)",
      category: "topology",
      code: "M9208",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "structFrameOfReferenceUid": "1.2.840.99999.INVALID_UID"',
      },
    },
    {
      id: "negative-beam-mu",
      title: "Zero energy and negative Monitor Units",
      description: "TREATMENT beam specifies 0.0 MeV energy and negative metersetMu -100.0 (M9209)",
      category: "physics",
      code: "M9209",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "beams": [{ "beamNumber": 2, "name": "FAULT_BEAM", "energyMeV": 0.0, "metersetMu": -100.0 }]',
      },
    },
    {
      id: "fractionation-type-mismatch",
      title: "Unclosed CLOSED_PLANAR ROI contour",
      description: "Structure Rectum_Fault CLOSED_PLANAR contour has fewer than 3 vertices (M9207)",
      category: "topology",
      code: "M9207",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet:
          ',\n  "structures": [{ "roiNumber": 4, "name": "Rectum_Fault", "interpretedType": "ORGAN", "contours": [{ "z": 0.0, "geometricType": "CLOSED_PLANAR", "points": [[0.0, 0.0]] }] }]',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed DICOM-RT JSON array",
      description: "Missing closing bracket in DICOM-RT JSON payload (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "BrokenTag": [1, 2',
      },
    },
  ],

  cellml: [
    {
      id: "undefined-units-ref",
      title: "Variable references undefined CellML units",
      description: "Variable g_Na references undeclared units nonexistent_siemens (M9302)",
      category: "semantic",
      code: "M9302",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet: '    <variable name="g_Na" units="nonexistent_siemens" initial_value="120.0"/>\n  ',
      },
    },
    {
      id: "invalid-interface-type",
      title: "Unresolved CellML connection member",
      description: "Connection references nonexistent component missing_comp and variable V_missing (M9307)",
      category: "topology",
      code: "M9307",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/model>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/model>/,
        snippet:
          '  <connection>\n    <map_components component_1="membrane" component_2="missing_comp"/>\n    <map_variables variable_1="V" variable_2="V_missing"/>\n  </connection>\n',
      },
    },
    {
      id: "negative-capacitance",
      title: "Duplicate CellML variable declaration",
      description: "Redeclares variable time inside environment component (M9310)",
      category: "semantic",
      code: "M9310",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet: '    <variable name="time" units="millisecond" public_interface="out"/>\n  ',
      },
    },
    {
      id: "unclosed-cellml-tag",
      title: "Undeclared variable in CellML Content MathML",
      description: "Equation <ci> references undeclared identifier undeclared_math_var (M9309)",
      category: "semantic",
      code: "M9309",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet:
          '    <math xmlns="http://www.w3.org/1998/Math/MathML">\n      <apply><eq/><ci>V</ci><ci>undeclared_math_var</ci></apply>\n    </math>\n  ',
      },
    },
  ],

  febio: [
    {
      id: "negative-density",
      title: "Negative hyperelastic tissue density",
      description: "Material InvalidTissue defines non-physical negative density (FEB-DENS)",
      category: "physics",
      code: "FEB-DENS",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/Material>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Material>/,
        snippet:
          '    <material id="2" name="InvalidTissue" type="Mooney-Rivlin">\n      <density>-1050.0</density>\n      <c1>10.0e3</c1>\n    </material>\n  ',
      },
    },
    {
      id: "duplicate-material-id",
      title: "Duplicate FEBio material id",
      description: "Reuses existing material id='1' in <Material> section (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/Material>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Material>/,
        snippet:
          '    <material id="1" name="DuplicateMat" type="neo-Hookean">\n      <density>1000.0</density>\n    </material>\n  ',
      },
    },
    {
      id: "negative-timestep",
      title: "Negative FEBio solver step_size",
      description: "Control step_size must be strictly positive (M9406)",
      category: "physics",
      code: "M9406",
      anchor: {
        fallbackRegex: /<step_size>/,
        position: "before",
        snippet: "<step_size>-0.05</step_size>\n    ",
      },
    },
    {
      id: "unclosed-febio-tag",
      title: "SolidDomain references undefined material ID",
      description: "SolidDomain fault_domain references undeclared material NonExistentMat_999 (M9407)",
      category: "semantic",
      code: "M9407",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/febio_spec>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/febio_spec>/,
        snippet: '  <MeshDomains>\n    <SolidDomain name="fault_domain" mat="NonExistentMat_999"/>\n  </MeshDomains>\n',
      },
    },
  ],

  nifti: [
    {
      id: "mismatched-header-size",
      title: "Non-unit NIfTI qform quaternion norm",
      description: "Quaternion parameters b^2 + c^2 + d^2 = 3.0 > 1.0 violate unit sphere constraint (M9504)",
      category: "physics",
      code: "M9504",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "quatern_b": 1.0,\n  "quatern_c": 1.0,\n  "quatern_d": 1.0',
      },
    },
    {
      id: "negative-voxel-dim",
      title: "Non-positive voxel spacing in pixdim",
      description: "Voxel grid spacing contains negative and zero spatial extents (M9502)",
      category: "physics",
      code: "M9502",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "pixdim": [1.0, -1.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]',
      },
    },
    {
      id: "invalid-datatype-code",
      title: "Unsupported NIfTI datatype code",
      description: "Datatype code 9999 does not map to any NIfTI-1 voxel encoding (M9507)",
      category: "type",
      code: "M9507",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "datatype": 9999',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed NIfTI JSON sform array",
      description: "Truncated affine matrix array inside NIfTI sidecar (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "broken_sform": [1.0, 0.0',
      },
    },
  ],

  topas: [
    {
      id: "dangling-parent-comp",
      title: "Geometry references nonexistent Parent",
      description: "FaultBox specifies Parent = NonExistentVolume (TOPAS-PARENT)",
      category: "topology",
      code: "TOPAS-PARENT",
      anchor: {
        position: "after",
        snippet: '\ns:Ge/FaultBox/Type = "TsBox"\ns:Ge/FaultBox/Parent = "NonExistentVolume"',
      },
    },
    {
      id: "negative-beam-energy",
      title: "Negative proton beam kinetic energy",
      description: "BeamEnergy -150.0 MeV violates physical positivity (TOPAS-ENERGY)",
      category: "physics",
      code: "TOPAS-ENERGY",
      anchor: {
        position: "after",
        snippet: "\nd:So/ProtonBeam/BeamEnergy = -150.0 MeV",
      },
    },
    {
      id: "type-prefix-mismatch",
      title: "TOPAS i: integer prefix type mismatch",
      description: "Assigns string literal to integer-typed TOPAS parameter i:Ge/... (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: '\ni:Ge/WaterPhantom/HLX = "not_an_integer"',
      },
    },
    {
      id: "malformed-param-syntax",
      title: "Missing TOPAS parameter value",
      description: "Parameter assignment omits right-hand value and unit (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nd:Ge/BrokenVolume/HLZ =",
      },
    },
  ],

  "three-mf": [
    {
      id: "dangling-vertex-index",
      title: "Triangle references out-of-range vertex",
      description: "Triangle v3='99' exceeds the 4-vertex mesh table (3MF-MESH)",
      category: "topology",
      code: "3MF-MESH",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/triangles>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/triangles>/,
        snippet: '          <triangle v1="0" v2="1" v3="99"/>\n        ',
      },
    },
    {
      id: "degenerate-triangle",
      title: "Degenerate zero-area triangle",
      description: "Triangle repeats vertex index v1=v2='1' collapsing face area (3MF-DEGEN)",
      category: "physics",
      code: "3MF-DEGEN",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/triangles>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/triangles>/,
        snippet: '          <triangle v1="1" v2="1" v3="2"/>\n        ',
      },
    },
    {
      id: "dangling-build-object",
      title: "Build item references missing objectid",
      description: "Build item references nonexistent resource objectid='999' (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/build>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/build>/,
        snippet: '<item objectid="999"/>',
      },
    },
    {
      id: "unclosed-3mf-tag",
      title: "Duplicate 3MF object ID in resources",
      description: "Redeclares resource object id='2' inside <resources> (M9710)",
      category: "semantic",
      code: "M9710",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/resources>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/resources>/,
        snippet: '    <object id="2" name="DuplicateGuide" type="model"/>\n  ',
      },
    },
  ],

  igtl: [
    {
      id: "dangling-parent-frame",
      title: "Disconnected OpenIGTLink coordinate transform",
      description: "Server transform ProbeTipToWorld has no connected path in transform graph (M9803)",
      category: "topology",
      code: "M9803",
      anchor: {
        position: "after",
        snippet:
          '\n<Transform From="ProbeTip" To="MissingTrackerFrame" Matrix="1 0 0 0  0 1 0 0  0 0 1 0  0 0 0 1"/>\n<PlusOpenIGTLinkServer Id="NavServer" ListeningPort="18944"><Transform Name="ProbeTipToWorld"/></PlusOpenIGTLinkServer>',
      },
    },
    {
      id: "non-orthonormal-matrix",
      title: "Singular non-orthonormal SE(3) transform",
      description: "4x4 homogeneous transform has zero determinant and invalid bottom row (M9801)",
      category: "physics",
      code: "M9801",
      anchor: {
        position: "after",
        snippet: '\n<Transform From="FaultProbe" To="TrackerBase" Matrix="2 0 0 0  0 0 0 0  0 0 1 0  0 0 0 0"/>',
      },
    },
    {
      id: "negative-timestamp",
      title: "Negative tracker device AcquisitionRate",
      description: "Tracker device AcquisitionRate -30 Hz must be strictly positive (M9806)",
      category: "physics",
      code: "M9806",
      anchor: {
        position: "after",
        snippet: '\n<Device Id="OpticalTrackerFault" Type="Polaris" AcquisitionRate="-30"/>',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed OpenIGTLink message object",
      description: "Truncated JSON object inside OpenIGTLink session descriptor (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "brokenPacket": { "type": "STATUS"',
      },
    },
  ],
};
