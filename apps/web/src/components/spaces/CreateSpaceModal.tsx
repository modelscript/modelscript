// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ArrowRightIcon,
  BeakerIcon,
  CheckIcon,
  CommentDiscussionIcon,
  CpuIcon,
  DatabaseIcon,
  EyeClosedIcon,
  FileCodeIcon,
  FlameIcon,
  GearIcon,
  GlobeIcon,
  OrganizationIcon,
  PersonIcon,
  PlusIcon,
  PulseIcon,
  RepoIcon,
  RocketIcon,
  ShieldCheckIcon,
  SparkleIcon,
  ZapIcon,
} from "@primer/octicons-react";
import { Button, Dialog, Flash } from "@primer/react";
import React, { useEffect, useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import styled from "styled-components";
import {
  createOrganization,
  createSpace,
  getMyOrganizations,
  getSpaceDomainPresets,
  type Organization,
  type SpaceDomainPreset,
  type SpaceOwnerType,
} from "../../api";
import { useAuth } from "../../AuthContext";
import { useCapabilities } from "../../CapabilitiesContext";
import { useInstanceBranding } from "../../InstanceBrandingContext";
import { getApiErrorMessage } from "../../util/error";
import { useToast } from "../ToastContext";

interface SpaceDomainPresetWithStarter extends SpaceDomainPreset {
  defaultChannels?: Array<{ name: string; topic: string }> | undefined;
  starterDocs?: Array<{ title: string }> | undefined;
}

interface CreateSpaceModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultOwnerType?: SpaceOwnerType;
  defaultOrganizationSlug?: string;
  onCreated?: (namespace: string, slug: string) => void;
}

const FALLBACK_PRESETS: SpaceDomainPreset[] = [
  {
    id: "systems_general",
    name: "Core Systems Engineering & Multiphysics",
    shortLabel: "Systems & DAE",
    icon: "cpu",
    accentColor: "#3b82f6",
    description:
      "Unified MBSE, acausal Modelica DAE simulation, SysML v2 architecture, ReqIF requirements traceability, and FMI co-simulation.",
    replacesTools: ["Confluence", "MagicDraw / Cameo", "Teamcenter", "SharePoint", "Slack"],
    complianceStandards: ["ISO 15288", "OMG SysML v2", "FMI 2.0/3.0", "NIST OSCAL"],
    languages: ["modelica", "modelscript", "sysml2", "ssp", "reqif", "oscal", "owl2", "csv"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: {
      language: "modelica",
      title: "SystemBaseline",
      code: "model SystemBaseline ... end SystemBaseline;",
    },
  },
  {
    id: "automotive_robotics",
    name: "Automotive, Robotics & Multibody Systems",
    shortLabel: "Automotive & Robotics",
    icon: "gear",
    accentColor: "#ef4444",
    description:
      "ISO 26262 functional safety, AUTOSAR Classic/Adaptive architectures, URDF robotics, OpenDRIVE roads, and Simpack/Adams dynamics.",
    replacesTools: ["PTC Windchill", "Vector DaVinci", "CarSim / TruckSim", "ROS bags"],
    complianceStandards: ["ISO 26262 ASIL D", "AUTOSAR 4.4 / Adaptive", "ASAM OpenDRIVE", "OpenSCENARIO 2.0"],
    languages: ["autosar", "urdf", "opendrive", "openscenario", "adams", "simpack", "gtsuite", "gensys"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "urdf", title: "RobotArm", code: "" },
  },
  {
    id: "power_rf_grid",
    name: "Electric Power Grids, RF & Power Electronics",
    shortLabel: "Power Grids & RF",
    icon: "zap",
    accentColor: "#10b981",
    description:
      "Transmission & distribution EMT simulation, NERC CIP compliance, IEC 61970/61968 CIM/CGMES grid models, and SPICE power electronics.",
    replacesTools: ["PSCAD / EMTDC", "Siemens PSS/E", "ETAP", "Ansys HFSS", "Keysight ADS"],
    complianceStandards: ["NERC CIP-005/007/010", "IEEE 1547-2018", "IEC 61970 CIM / CGMES", "FERC CEII"],
    languages: ["pscad", "psse", "cgmes", "opendss", "spice", "verilog-a", "touchstone", "ibis"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "pscad", title: "InverterGridTie", code: "" },
  },
  {
    id: "aerospace_cad",
    name: "3D CAD, Continuum Physics & Aerospace",
    shortLabel: "3D CAD & Aerospace",
    icon: "rocket",
    accentColor: "#8b5cf6",
    description:
      "STEP AP242 MBE/MBD, OpenCASCADE solid modeling, NASTRAN/OpenFOAM physics, and MIL-STD-881E flight dynamics.",
    replacesTools: ["Dassault CATIA / 3DEXPERIENCE", "Siemens NX", "Ansys Mechanical", "Enovia"],
    complianceStandards: ["ISO 10303 STEP AP242", "MIL-STD-881E", "NASA-STD-7009A", "DO-178C DAL A"],
    languages: ["step", "qif", "scad", "usd", "fea", "cfd", "simulink", "easy5", "jsbsim"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "step", title: "RocketNozzle", code: "" },
  },
  {
    id: "oil_gas_process",
    name: "Oil, Gas & Process Engineering",
    shortLabel: "Oil, Gas & Process",
    icon: "flame",
    accentColor: "#f59e0b",
    description:
      "Multiphase flow dynamics, compositional reservoir simulation, petrochemical process flowsheets, and water distribution networks.",
    replacesTools: ["Schlumberger OLGA", "Aspen HYSYS / Plus", "Schlumberger ECLIPSE", "Honeywell UniSim"],
    complianceStandards: ["API RP 14E", "ASME B31.3", "OSHA 1910.119 PSM", "NORSOK P-002"],
    languages: [
      "olga",
      "lps",
      "aspen",
      "eclipse",
      "intersect",
      "tnavigator",
      "cmg",
      "nexus",
      "epanet",
      "swmm",
      "relap5",
      "energyplus",
    ],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "olga", title: "SubseaPipeline", code: "" },
  },
  {
    id: "pharma_chem_bio",
    name: "Chemistry, Systems Biology & Pharmacology",
    shortLabel: "Pharma & Bio",
    icon: "flask",
    accentColor: "#ec4899",
    description:
      "Systems pharmacology (QSP), enzyme kinetics, PBPK bioavailability, biochemical reaction networks, and molecular cheminformatics.",
    replacesTools: ["Certara Phoenix WinNonlin", "Simcyp", "NONMEM", "Schrodinger Suite"],
    complianceStandards: ["FDA 21 CFR Part 11", "ICH M12 / E6(R2)", "CDISC SEND", "MIAME / MIRIAM"],
    languages: ["sbml", "antimony", "cantera", "smiles", "nmtran", "sbol", "bngl", "genbank"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "antimony", title: "EnzymeKinetics", code: "" },
  },
  {
    id: "med_radiology",
    name: "Medical Imaging, Radiation Oncology & Biomechanics",
    shortLabel: "Medical & Biomech",
    icon: "pulse",
    accentColor: "#06b6d4",
    description:
      "DICOM-RT treatment planning, musculoskeletal biomechanics, Monte Carlo dosimetry, and finite-element tissue biomechanics.",
    replacesTools: ["Varian Eclipse", "Elekta Monaco", "AnyBody Modeling", "Mimics"],
    complianceStandards: ["FDA 510(k) / SaMD", "IEC 62304 Class C", "DICOM Part 3 / PS 3.3", "AAPM TG-51"],
    languages: ["opensim", "dicom-rt", "cellml", "febio", "nifti", "topas", "three-mf", "igtl"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "opensim", title: "GaitModel", code: "" },
  },
  {
    id: "ai_dataset",
    name: "AI Datasets, Corpus Shards & Provenance",
    shortLabel: "AI Datasets & Corpus",
    icon: "database",
    accentColor: "#a855f7",
    description:
      "Versioned m_init training shards, overlay patches, DiskANN memory curation, and cryptographic provenance attribution.",
    replacesTools: ["Hugging Face Hub", "DVC", "W&B Artifacts", "Label Studio"],
    complianceStandards: ["ModelScript Provenance", "Overlay Audit", "W3C PROV-O"],
    languages: ["modelscript", "modelica", "sysml2", "json", "parquet"],
    enabledTabs: ["overview", "ai", "code", "issues", "changes", "docs", "repos"],
    sampleCodeSnippet: { language: "modelscript", title: "DatasetRecipe", code: "" },
  },
  {
    id: "rlvr_benchmark",
    name: "RLVR Verification & Benchmark Arena",
    shortLabel: "RLVR & Benchmarks",
    icon: "beaker",
    accentColor: "#14b8a6",
    description:
      "Compiler-verified RLVR evaluation suites, solver tolerance benchmarks, and isolated worker/gVisor verification runners.",
    replacesTools: ["SWE-bench Harnesses", "Weights & Biases Eval", "Jenkins CI"],
    complianceStandards: ["RLVR Verifier", "Ed25519 Certificates", "Reproducible Seeds"],
    languages: ["modelica", "modelscript", "sysml2", "spice", "verilog-a"],
    enabledTabs: ["overview", "ai", "canvas", "code", "issues", "changes", "chat", "docs", "repos"],
    sampleCodeSnippet: { language: "modelica", title: "RlvrBenchmark", code: "" },
  },
];

const PRESET_ICONS: Record<string, React.ReactElement> = {
  systems_general: <CpuIcon size={18} />,
  automotive_robotics: <GearIcon size={18} />,
  power_rf_grid: <ZapIcon size={18} />,
  aerospace_cad: <RocketIcon size={18} />,
  oil_gas_process: <FlameIcon size={18} />,
  pharma_chem_bio: <BeakerIcon size={18} />,
  med_radiology: <PulseIcon size={18} />,
  ai_dataset: <DatabaseIcon size={18} />,
  rlvr_benchmark: <SparkleIcon size={18} />,
};

const ModalSplitGrid = styled.div`
  flex: 1;
  overflow-y: auto;
  padding: 24px 28px;
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(min(100%, 320px), 1fr);
  gap: 28px;
  align-items: start;
  box-sizing: border-box;

  @media (max-width: 820px) {
    grid-template-columns: minmax(0, 1fr);
    padding: 16px;
    gap: 20px;
  }
`;

export const CreateSpaceModal: React.FC<CreateSpaceModalProps> = ({
  isOpen,
  onClose,
  defaultOwnerType = "user",
  defaultOrganizationSlug,
  onCreated,
}) => {
  const { user } = useAuth();
  const { edition } = useCapabilities();
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript Network";
  const navigate = useNavigate();
  const toast = useToast();
  const nameInputId = useId();

  const [presets, setPresets] = useState<SpaceDomainPreset[]>(FALLBACK_PRESETS);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [ownerType, setOwnerType] = useState<SpaceOwnerType>(defaultOwnerType);
  const [selectedOrgSlug, setSelectedOrgSlug] = useState<string>(defaultOrganizationSlug || "");
  const [showNewOrgForm, setShowNewOrgForm] = useState(false);
  const [newOrgSlug, setNewOrgSlug] = useState("");
  const [newOrgName, setNewOrgName] = useState("");

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [tagline, setTagline] = useState("");
  const [selectedPreset, setSelectedPreset] = useState<string>("systems_general");
  const [visibility, setVisibility] = useState<"public" | "unlisted">("public");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setOwnerType(defaultOwnerType);
    if (defaultOrganizationSlug) setSelectedOrgSlug(defaultOrganizationSlug);
    void getSpaceDomainPresets()
      .then((list) => {
        if (list && list.length > 0) {
          const existingIds = new Set(list.map((p) => p.id));
          const extraPresets = FALLBACK_PRESETS.filter((p) => !existingIds.has(p.id));
          setPresets([...list, ...extraPresets]);
        }
      })
      .catch(() => {});
    void getMyOrganizations()
      .then((orgs) => {
        setOrganizations(orgs);
        if (!defaultOrganizationSlug && orgs.length > 0 && !selectedOrgSlug) {
          setSelectedOrgSlug(orgs[0]!.slug);
        }
      })
      .catch(() => {});
  }, [isOpen, defaultOwnerType, defaultOrganizationSlug, selectedOrgSlug]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        // Trigger submit
        const form = document.getElementById("create-space-form") as HTMLFormElement | null;
        if (form) form.requestSubmit();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const activePreset: SpaceDomainPresetWithStarter =
    presets.find((p) => p.id === selectedPreset) || presets[0] || FALLBACK_PRESETS[0]!;

  const handleNameChange = (val: string) => {
    setName(val);
    if (!slugManuallyEdited) {
      setSlug(
        val
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48),
      );
    }
  };

  const handleCreateNewOrg = async () => {
    if (!newOrgSlug.trim() || !newOrgName.trim()) {
      setError("Organization slug and name are required");
      return;
    }
    try {
      setSubmitting(true);
      setError(null);
      const createdOrg = await createOrganization({
        slug: newOrgSlug.trim().toLowerCase(),
        name: newOrgName.trim(),
      });
      setOrganizations((prev) => [...prev, createdOrg]);
      setSelectedOrgSlug(createdOrg.slug);
      setOwnerType("organization");
      setShowNewOrgForm(false);
      setNewOrgSlug("");
      setNewOrgName("");
      toast.success(`Created organization @${createdOrg.slug}`);
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, "Failed to create organization"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !slug.trim()) {
      setError("Space name and slug are required");
      return;
    }
    if (ownerType === "organization" && !selectedOrgSlug) {
      setError("Please select or create an Organization to own this Space");
      return;
    }

    try {
      setSubmitting(true);
      setError(null);
      const res = await createSpace({
        name: name.trim(),
        slug: slug.trim().toLowerCase(),
        tagline: tagline.trim() || undefined,
        ownerType,
        organizationSlug: ownerType === "organization" ? selectedOrgSlug : undefined,
        domainPreset: selectedPreset,
        visibility,
      });

      const ns = res.space.owner_namespace;
      toast.success(`Created Space @${ns}/${res.space.slug}`);
      onClose();
      if (onCreated) {
        onCreated(ns, res.space.slug);
      } else {
        navigate(`/@${ns}/${res.space.slug}`);
      }
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, "Failed to create Space"));
    } finally {
      setSubmitting(false);
    }
  };

  const ownerNamespacePreview =
    ownerType === "organization" ? `@${selectedOrgSlug || "organization"}` : `@${user?.username || "personal"}`;

  const currentSlugDisplay = slug || "space-slug";

  // Symmetrical Domain Blueprints: 1 Featured Hero + 6 Domain Cards
  const heroPreset = presets.find((p) => p.id === "systems_general") || presets[0] || FALLBACK_PRESETS[0];
  const domainPresets = presets.filter((p) => p.id !== "systems_general");

  return (
    <Dialog
      title="Create an Engineering Space"
      subtitle="A unified home for your living specifications, simulation models, Git vault, and team discussions."
      width="xlarge"
      onClose={onClose}
    >
      <div style={{ display: "flex", flexDirection: "column", maxHeight: "76vh", overflow: "hidden" }}>
        {error && (
          <Flash variant="danger" style={{ marginBottom: "12px" }}>
            {error}
          </Flash>
        )}

        {/* Modal Body: Split-Pane Studio (Form on Left, Live Manifest Preview on Right) */}
        <ModalSplitGrid>
          {/* Left Column: Form Controls */}
          <form
            id="create-space-form"
            onSubmit={handleSubmit}
            style={{ display: "flex", flexDirection: "column", gap: "22px", minWidth: 0 }}
          >
            {/* 1. Space Owner & Namespace */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  flexWrap: "wrap",
                  gap: "6px",
                  marginBottom: "8px",
                }}
              >
                <label
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))",
                  }}
                >
                  Space Owner & Namespace
                </label>
                <span style={{ fontSize: "11px", color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))" }}>
                  Who owns this digital thread
                </span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))",
                  gap: "10px",
                }}
              >
                {/* Personal Profile Option */}
                <button
                  type="button"
                  onClick={() => setOwnerType("user")}
                  style={{
                    padding: "12px 14px",
                    borderRadius: "12px",
                    border:
                      ownerType === "user"
                        ? "2px solid var(--borderColor-accent-emphasis, #0969da)"
                        : "1px solid var(--borderColor-default, var(--color-border-default))",
                    background:
                      ownerType === "user"
                        ? "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.12))"
                        : "var(--bgColor-muted, var(--color-canvas-subtle))",
                    color: "var(--fgColor-default, inherit)",
                    textAlign: "left",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <div
                      style={{
                        width: "24px",
                        height: "24px",
                        borderRadius: "6px",
                        background:
                          ownerType === "user"
                            ? "var(--bgColor-accent-emphasis, #0969da)"
                            : "var(--bgColor-neutral-muted, rgba(127, 127, 127, 0.2))",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: ownerType === "user" ? "#fff" : "var(--fgColor-default, inherit)",
                      }}
                    >
                      <PersonIcon size={14} />
                    </div>
                    <span style={{ fontWeight: 700, fontSize: "13px" }}>Personal (@{user?.username || "you"})</span>
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--fgColor-muted, var(--color-fg-muted))",
                      marginTop: "6px",
                      lineHeight: 1.4,
                    }}
                  >
                    Personal sandbox, lab notebook, and research repository
                  </div>
                </button>

                {/* Organization Option */}
                <button
                  type="button"
                  onClick={() => setOwnerType("organization")}
                  style={{
                    padding: "12px 14px",
                    borderRadius: "12px",
                    border:
                      ownerType === "organization"
                        ? "2px solid var(--borderColor-accent-emphasis, #0969da)"
                        : "1px solid var(--borderColor-default, var(--color-border-default))",
                    background:
                      ownerType === "organization"
                        ? "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.12))"
                        : "var(--bgColor-muted, var(--color-canvas-subtle))",
                    color: "var(--fgColor-default, inherit)",
                    textAlign: "left",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <div
                      style={{
                        width: "24px",
                        height: "24px",
                        borderRadius: "6px",
                        background:
                          ownerType === "organization"
                            ? "var(--bgColor-accent-emphasis, #0969da)"
                            : "var(--bgColor-neutral-muted, rgba(127, 127, 127, 0.2))",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: ownerType === "organization" ? "#fff" : "var(--fgColor-default, inherit)",
                      }}
                    >
                      <OrganizationIcon size={14} />
                    </div>
                    <span style={{ fontWeight: 700, fontSize: "13px" }}>Organization</span>
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--fgColor-muted, var(--color-fg-muted))",
                      marginTop: "6px",
                      lineHeight: 1.4,
                    }}
                  >
                    Enterprise program, vehicle platform, plant, or division
                  </div>
                </button>
              </div>

              {/* Organization Picker (if Organization selected) */}
              {ownerType === "organization" && (
                <div
                  style={{
                    marginTop: "10px",
                    padding: "12px 14px",
                    borderRadius: "12px",
                    background: "var(--bgColor-muted, var(--color-canvas-subtle))",
                    border: "1px solid var(--borderColor-accent-muted, rgba(59, 130, 246, 0.3))",
                  }}
                >
                  <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
                    <select
                      value={selectedOrgSlug}
                      onChange={(e) => setSelectedOrgSlug(e.target.value)}
                      style={{
                        flex: 1,
                        minWidth: "180px",
                        padding: "8px 12px",
                        borderRadius: "8px",
                        border: "1px solid var(--borderColor-default, var(--color-border-default))",
                        background: "var(--bgColor-default, var(--color-canvas-default))",
                        color: "var(--fgColor-default, inherit)",
                        fontSize: "13px",
                        outline: "none",
                      }}
                    >
                      {organizations.length === 0 && (
                        <option value="">No organizations found — create one below</option>
                      )}
                      {organizations.map((org) => (
                        <option key={org.id} value={org.slug}>
                          @{org.slug} — {org.name}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => setShowNewOrgForm((prev) => !prev)}
                      style={{
                        padding: "8px 12px",
                        borderRadius: "8px",
                        border: "1px solid var(--borderColor-accent-muted, rgba(59, 130, 246, 0.35))",
                        background: "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.1))",
                        color: "var(--fgColor-accent, #0969da)",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: "4px",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <PlusIcon size={12} />
                      {showNewOrgForm ? "Cancel" : "New Org"}
                    </button>
                  </div>

                  {showNewOrgForm && (
                    <div
                      style={{
                        marginTop: "12px",
                        paddingTop: "12px",
                        borderTop: "1px solid var(--borderColor-default, var(--color-border-default))",
                        display: "flex",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <input
                        type="text"
                        placeholder="org-slug (e.g. acme-aero)"
                        value={newOrgSlug}
                        onChange={(e) => setNewOrgSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}
                        style={{
                          flex: "1 1 140px",
                          padding: "7px 10px",
                          borderRadius: "6px",
                          border: "1px solid var(--borderColor-default, var(--color-border-default))",
                          background: "var(--bgColor-default, var(--color-canvas-default))",
                          color: "var(--fgColor-default, inherit)",
                          fontSize: "12px",
                        }}
                      />
                      <input
                        type="text"
                        placeholder="Organization Name"
                        value={newOrgName}
                        onChange={(e) => setNewOrgName(e.target.value)}
                        style={{
                          flex: "1 1 160px",
                          padding: "7px 10px",
                          borderRadius: "6px",
                          border: "1px solid var(--borderColor-default, var(--color-border-default))",
                          background: "var(--bgColor-default, var(--color-canvas-default))",
                          color: "var(--fgColor-default, inherit)",
                          fontSize: "12px",
                        }}
                      />
                      <button
                        type="button"
                        onClick={handleCreateNewOrg}
                        style={{
                          padding: "7px 14px",
                          borderRadius: "6px",
                          border: "none",
                          background: "var(--bgColor-accent-emphasis, #0969da)",
                          color: "#fff",
                          fontSize: "12px",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                      >
                        Create Organization
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 2. Space Name & URL */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  flexWrap: "wrap",
                  gap: "6px",
                  marginBottom: "8px",
                }}
              >
                <label
                  htmlFor={nameInputId}
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))",
                  }}
                >
                  Space Name & URL
                </label>
                <span style={{ fontSize: "11px", color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))" }}>
                  Short, memorable identifier
                </span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
                  gap: "10px",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <input
                    id={nameInputId}
                    type="text"
                    required
                    placeholder="e.g. F-150 Lightning BMS"
                    value={name}
                    onChange={(e) => handleNameChange(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "10px 14px",
                      borderRadius: "10px",
                      border: "1px solid var(--borderColor-default, var(--color-border-default))",
                      background: "var(--bgColor-default, var(--color-canvas-default))",
                      color: "var(--fgColor-default, inherit)",
                      fontSize: "14px",
                      boxSizing: "border-box",
                      outline: "none",
                    }}
                  />
                </div>

                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      borderRadius: "10px",
                      border: "1px solid var(--borderColor-default, var(--color-border-default))",
                      background: "var(--bgColor-default, var(--color-canvas-default))",
                      padding: "0 10px",
                      height: "40px",
                    }}
                  >
                    <span
                      style={{
                        color: "var(--fgColor-accent, #0969da)",
                        fontSize: "12px",
                        fontWeight: 600,
                        marginRight: "4px",
                        flexShrink: 0,
                      }}
                    >
                      {ownerNamespacePreview}/
                    </span>
                    <input
                      type="text"
                      required
                      placeholder="slug"
                      value={slug}
                      onChange={(e) => {
                        setSlugManuallyEdited(true);
                        setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        border: "none",
                        background: "transparent",
                        color: "var(--fgColor-default, inherit)",
                        fontSize: "13px",
                        fontFamily: "monospace",
                        outline: "none",
                        padding: 0,
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Tagline / Scope Summary */}
              <div style={{ marginTop: "10px" }}>
                <input
                  type="text"
                  placeholder="Engineering scope summary (e.g. High-voltage thermal management and ISO 26262 safety baselines)"
                  value={tagline}
                  onChange={(e) => setTagline(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "8px",
                    border: "1px solid var(--borderColor-default, var(--color-border-default))",
                    background: "var(--bgColor-default, var(--color-canvas-default))",
                    color: "var(--fgColor-default, inherit)",
                    fontSize: "12px",
                    boxSizing: "border-box",
                    outline: "none",
                  }}
                />
              </div>
            </div>

            {/* 3. Domain Blueprint Selector (Symmetrical 1 + 6 Layout) */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  flexWrap: "wrap",
                  gap: "6px",
                  marginBottom: "8px",
                }}
              >
                <label
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))",
                  }}
                >
                  Domain Blueprint
                </label>
                <span style={{ fontSize: "11px", color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))" }}>
                  Pre-configures compilers, channels & living docs
                </span>
              </div>

              {/* Hero / Baseline Card: Systems & Multiphysics */}
              {heroPreset && (
                <button
                  type="button"
                  onClick={() => setSelectedPreset(heroPreset.id)}
                  style={{
                    width: "100%",
                    marginBottom: "10px",
                    padding: "12px 14px",
                    borderRadius: "12px",
                    border:
                      selectedPreset === heroPreset.id
                        ? `2px solid ${heroPreset.accentColor}`
                        : "1px solid var(--borderColor-default, var(--color-border-default))",
                    background:
                      selectedPreset === heroPreset.id
                        ? "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.12))"
                        : "var(--bgColor-muted, var(--color-canvas-subtle))",
                    color: "var(--fgColor-default, inherit)",
                    textAlign: "left",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "12px",
                    transition: "all 0.15s ease",
                  }}
                >
                  <div
                    style={{
                      width: "36px",
                      height: "36px",
                      borderRadius: "10px",
                      background: "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.18))",
                      border: "1px solid var(--borderColor-accent-muted, rgba(59, 130, 246, 0.4))",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: heroPreset.accentColor,
                      flexShrink: 0,
                    }}
                  >
                    <CpuIcon size={20} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span
                        style={{
                          fontWeight: 700,
                          fontSize: "13px",
                          color:
                            selectedPreset === heroPreset.id
                              ? heroPreset.accentColor
                              : "var(--fgColor-default, inherit)",
                        }}
                      >
                        {heroPreset.name}
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: 700,
                          padding: "2px 6px",
                          borderRadius: "4px",
                          background: "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.15))",
                          color: "var(--fgColor-accent, #0969da)",
                          border: "1px solid var(--borderColor-accent-muted, rgba(59, 130, 246, 0.3))",
                        }}
                      >
                        Universal Baseline
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: "11px",
                        color: "var(--fgColor-muted, var(--color-fg-muted))",
                        marginTop: "3px",
                      }}
                    >
                      Modelica, ModelScript, SysML v2, SSP, ReqIF, FMI 2.0/3.0
                    </div>
                  </div>
                  {selectedPreset === heroPreset.id && (
                    <div
                      style={{
                        width: "20px",
                        height: "20px",
                        borderRadius: "50%",
                        background: heroPreset.accentColor,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#fff",
                        flexShrink: 0,
                      }}
                    >
                      <CheckIcon size={12} />
                    </div>
                  )}
                </button>
              )}

              {/* The 6 Domain Blueprints (Balanced Responsive Grid) */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))",
                  gap: "8px",
                }}
              >
                {domainPresets.map((preset) => {
                  const isSelected = preset.id === selectedPreset;
                  const iconElement = PRESET_ICONS[preset.id] || <SparkleIcon size={16} />;

                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => setSelectedPreset(preset.id)}
                      style={{
                        padding: "10px 12px",
                        borderRadius: "10px",
                        border: isSelected
                          ? `2px solid ${preset.accentColor}`
                          : "1px solid var(--borderColor-default, var(--color-border-default))",
                        background: isSelected
                          ? `color-mix(in srgb, ${preset.accentColor} 14%, transparent)`
                          : "var(--bgColor-muted, var(--color-canvas-subtle))",
                        color: "var(--fgColor-default, inherit)",
                        textAlign: "left",
                        cursor: "pointer",
                        display: "flex",
                        flexDirection: "column",
                        gap: "6px",
                        transition: "all 0.15s ease",
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <span style={{ color: preset.accentColor, display: "flex", alignItems: "center" }}>
                            {iconElement}
                          </span>
                          <span
                            style={{
                              fontWeight: 700,
                              fontSize: "12px",
                              color: isSelected ? preset.accentColor : "inherit",
                            }}
                          >
                            {preset.shortLabel}
                          </span>
                        </div>
                        {isSelected && (
                          <div
                            style={{
                              width: "16px",
                              height: "16px",
                              borderRadius: "50%",
                              background: preset.accentColor,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              color: "#fff",
                            }}
                          >
                            <CheckIcon size={10} />
                          </div>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: "11px",
                          color: "var(--fgColor-muted, var(--color-fg-muted))",
                          lineHeight: 1.35,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {preset.languages.slice(0, 4).join(", ")}
                        {preset.languages.length > 4 ? ` +${preset.languages.length - 4}` : ""}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Active Blueprint Feature Summary (Refined Card) */}
              {activePreset && (
                <div
                  style={{
                    marginTop: "10px",
                    padding: "10px 14px",
                    borderRadius: "10px",
                    background: "var(--bgColor-muted, var(--color-canvas-subtle))",
                    border: "1px solid var(--borderColor-default, var(--color-border-default))",
                    fontSize: "11px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <span style={{ color: "var(--fgColor-muted, var(--color-fg-muted))", fontWeight: 600 }}>
                      Replaces:
                    </span>
                    {activePreset.replacesTools.map((tool) => (
                      <span
                        key={tool}
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          background: "var(--bgColor-default, var(--color-canvas-default))",
                          border: "1px solid var(--borderColor-default, var(--color-border-default))",
                          color: "var(--fgColor-default, inherit)",
                          fontSize: "10px",
                        }}
                      >
                        {tool}
                      </span>
                    ))}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <span
                      style={{
                        color: "var(--fgColor-muted, var(--color-fg-muted))",
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        gap: "4px",
                      }}
                    >
                      <ShieldCheckIcon size={12} /> Compliance:
                    </span>
                    {activePreset.complianceStandards.map((std) => (
                      <span
                        key={std}
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          background: "var(--bgColor-success-muted, rgba(16, 185, 129, 0.12))",
                          color: "var(--fgColor-success, #1a7f37)",
                          fontSize: "10px",
                          border: "1px solid var(--borderColor-success-muted, rgba(16, 185, 129, 0.25))",
                        }}
                      >
                        {std}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* 4. Visibility & Governance */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  flexWrap: "wrap",
                  gap: "6px",
                  marginBottom: "8px",
                }}
              >
                <label
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))",
                  }}
                >
                  Visibility & Governance
                </label>
                <span style={{ fontSize: "11px", color: "var(--fgColor-muted, var(--color-fg-muted, #656d76))" }}>
                  All Spaces are open-read within the instance; write and approval permissions are governed by roles
                </span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 150px), 1fr))",
                  gap: "8px",
                }}
              >
                {/* Public */}
                <button
                  type="button"
                  onClick={() => setVisibility("public")}
                  style={{
                    padding: "10px 12px",
                    borderRadius: "10px",
                    border:
                      visibility === "public"
                        ? "2px solid var(--borderColor-accent-emphasis, #0969da)"
                        : "1px solid var(--borderColor-default, var(--color-border-default))",
                    background:
                      visibility === "public"
                        ? "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.12))"
                        : "var(--bgColor-muted, var(--color-canvas-subtle))",
                    color: "var(--fgColor-default, inherit)",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, fontSize: "12px" }}>
                    <GlobeIcon size={14} />
                    <span>Public</span>
                  </div>
                  <div
                    style={{
                      fontSize: "10px",
                      color: "var(--fgColor-muted, var(--color-fg-muted))",
                      marginTop: "4px",
                      lineHeight: 1.3,
                    }}
                  >
                    {edition === "fe"
                      ? `Listed in public directory on ${brandName}; open-read with role-governed writes`
                      : edition === "ee"
                        ? `Open-read across ${brandName} and listed in directory; writes governed by roles`
                        : `Publicly discoverable and may federate; writes governed by roles`}
                  </div>
                </button>

                {/* Unlisted */}
                <button
                  type="button"
                  onClick={() => setVisibility("unlisted")}
                  style={{
                    padding: "10px 12px",
                    borderRadius: "10px",
                    border:
                      visibility === "unlisted"
                        ? "2px solid var(--borderColor-accent-emphasis, #0969da)"
                        : "1px solid var(--borderColor-default, var(--color-border-default))",
                    background:
                      visibility === "unlisted"
                        ? "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.12))"
                        : "var(--bgColor-muted, var(--color-canvas-subtle))",
                    color: "var(--fgColor-default, inherit)",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, fontSize: "12px" }}>
                    <EyeClosedIcon size={14} />
                    <span>Unlisted</span>
                  </div>
                  <div
                    style={{
                      fontSize: "10px",
                      color: "var(--fgColor-muted, var(--color-fg-muted))",
                      marginTop: "4px",
                      lineHeight: 1.3,
                    }}
                  >
                    Open-read via direct link within the instance; hidden from explore feeds
                  </div>
                </button>
              </div>
            </div>
          </form>

          {/* Right Column: Live Space Blueprint Reactive Manifest */}
          <div
            style={{
              background: "var(--bgColor-muted, var(--color-canvas-subtle))",
              border: "1px solid var(--borderColor-default, var(--color-border-default))",
              borderRadius: "14px",
              padding: "18px",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
              position: "sticky",
              top: 0,
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                borderBottom: "1px solid var(--borderColor-default, var(--color-border-default))",
                paddingBottom: "10px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span
                  style={{
                    display: "inline-block",
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: "#10b981",
                    boxShadow: "0 0 8px #10b981",
                  }}
                />
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    letterSpacing: "0.04em",
                    textTransform: "uppercase",
                    color: "var(--fgColor-muted, var(--color-fg-muted))",
                  }}
                >
                  Live Space Blueprint
                </span>
              </div>
              <span
                style={{
                  fontSize: "10px",
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: "999px",
                  background: "var(--bgColor-accent-muted, rgba(59, 130, 246, 0.15))",
                  color: "var(--fgColor-accent, #0969da)",
                  border: "1px solid var(--borderColor-accent-muted, rgba(59, 130, 246, 0.3))",
                }}
              >
                {activePreset.shortLabel}
              </span>
            </div>

            {/* Simulated Space Identity Banner */}
            <div
              style={{
                padding: "12px",
                borderRadius: "10px",
                background: "var(--bgColor-default, var(--color-canvas-default))",
                border: "1px solid var(--borderColor-default, var(--color-border-default))",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <div
                  style={{
                    width: "36px",
                    height: "36px",
                    borderRadius: "8px",
                    background: activePreset.accentColor,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#ffffff",
                    fontWeight: 800,
                    fontSize: "15px",
                    boxShadow: `0 4px 12px ${activePreset.accentColor}44`,
                  }}
                >
                  {(name.trim() || "Space")[0]?.toUpperCase()}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      fontWeight: 700,
                      fontSize: "14px",
                      color: "var(--fgColor-default, inherit)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {name.trim() || "Untitled Space"}
                  </div>
                  <div style={{ fontSize: "11px", color: "var(--fgColor-accent, #0969da)", fontFamily: "monospace" }}>
                    {ownerNamespacePreview}/{currentSlugDisplay}
                  </div>
                </div>
              </div>
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--fgColor-muted, var(--color-fg-muted))",
                  marginTop: "8px",
                  lineHeight: 1.35,
                  fontStyle: tagline ? "normal" : "italic",
                }}
              >
                {tagline.trim() ||
                  "Living multiphysics models, DAE simulation baselines, and engineering verification thread."}
              </div>
            </div>

            {/* Provisioned Git Vault Remote */}
            <div>
              <div
                style={{
                  fontSize: "10px",
                  fontWeight: 700,
                  textTransform: "uppercase",
                  color: "var(--fgColor-muted, var(--color-fg-muted))",
                  marginBottom: "4px",
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <RepoIcon size={12} /> Provisioned Git Vault
              </div>
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--bgColor-default, var(--color-canvas-default))",
                  border: "1px solid var(--borderColor-default, var(--color-border-default))",
                  fontSize: "11px",
                  fontFamily: "monospace",
                  color: "var(--fgColor-accent, #0969da)",
                  wordBreak: "break-all",
                }}
              >
                git@modelscript.net:{ownerNamespacePreview.replace("@", "")}/{currentSlugDisplay}.git
              </div>
            </div>

            {/* Pre-Configured Channels */}
            <div>
              <div
                style={{
                  fontSize: "10px",
                  fontWeight: 700,
                  textTransform: "uppercase",
                  color: "var(--fgColor-muted, var(--color-fg-muted))",
                  marginBottom: "6px",
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <CommentDiscussionIcon size={12} /> Pre-Seeded Channels ({activePreset.defaultChannels?.length || 4})
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {(
                  activePreset.defaultChannels || [
                    { name: "announcements", topic: "Releases & milestone baselines" },
                    { name: "general", topic: "Cross-disciplinary modeling discussion" },
                    { name: "architecture-reviews", topic: "SysML v2 & ECO sign-offs" },
                    { name: "ci-benchmarks", topic: "Continuous simulation regression results" },
                  ]
                )
                  .slice(0, 4)
                  .map((ch) => (
                    <div
                      key={ch.name}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: "11px",
                        padding: "4px 8px",
                        borderRadius: "6px",
                        background: "var(--bgColor-default, var(--color-canvas-default))",
                        border: "1px solid var(--borderColor-default, var(--color-border-default))",
                      }}
                    >
                      <span style={{ fontWeight: 600, color: "var(--fgColor-default, inherit)" }}>#{ch.name}</span>
                      <span
                        style={{
                          color: "var(--fgColor-muted, var(--color-fg-muted))",
                          fontSize: "10px",
                          maxWidth: "160px",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {ch.topic}
                      </span>
                    </div>
                  ))}
              </div>
            </div>

            {/* Starter Living Docs */}
            <div>
              <div
                style={{
                  fontSize: "10px",
                  fontWeight: 700,
                  textTransform: "uppercase",
                  color: "var(--fgColor-muted, var(--color-fg-muted))",
                  marginBottom: "6px",
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <FileCodeIcon size={12} /> Starter Living Docs ({activePreset.starterDocs?.length || 2})
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {(
                  activePreset.starterDocs || [
                    { title: "System Architecture & Living Specification" },
                    { title: "Design Verification Plan & Report (DVP&R)" },
                  ]
                ).map((doc) => (
                  <div
                    key={doc.title}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      fontSize: "11px",
                      color: "var(--fgColor-muted, var(--color-fg-muted))",
                      padding: "4px 8px",
                      borderRadius: "6px",
                      background: "var(--bgColor-default, var(--color-canvas-default))",
                      border: "1px solid var(--borderColor-default, var(--color-border-default))",
                    }}
                  >
                    <span style={{ color: "var(--fgColor-accent, #0969da)" }}>📄</span>
                    <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {doc.title}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </ModalSplitGrid>

        {/* Modal Footer */}
        <div
          style={{
            padding: "14px 4px 0",
            borderTop: "1px solid var(--ms-divider, var(--color-border))",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexShrink: 0,
          }}
        >
          <div
            style={{
              fontSize: "11px",
              color: "var(--color-text-muted)",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <span>Keyboard shortcut:</span>
            <kbd
              style={{
                padding: "2px 6px",
                borderRadius: "4px",
                background: "var(--ms-surface-hover)",
                border: "1px solid var(--ms-border, var(--color-border))",
                fontFamily: "var(--ms-font-mono, monospace)",
                fontSize: "10px",
                color: "var(--color-text-secondary)",
              }}
            >
              ⌘/Ctrl + Enter
            </kbd>
            <span>to provision</span>
          </div>

          <div style={{ display: "flex", gap: "8px" }}>
            <Button type="button" variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="create-space-form"
              variant="primary"
              disabled={submitting}
              trailingAction={!submitting ? ArrowRightIcon : undefined}
            >
              {submitting ? "Provisioning Git Vault & Channels..." : "Create Space"}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};

export default CreateSpaceModal;
