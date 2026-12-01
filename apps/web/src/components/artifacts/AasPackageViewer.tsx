// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { CheckIcon, CopyIcon, DownloadIcon, FileCodeIcon, PackageIcon, ToolsIcon } from "@primer/octicons-react";
import { Button, Text } from "@primer/react";
import React, { useEffect, useState } from "react";
import { sanitizeHttpUrl } from "../../util/url";
import CadStepViewer from "./CadStepViewer";

export interface AasBomItem {
  name: string;
  partNumber?: string | undefined;
  category?: string | undefined;
  quantity?: number | undefined;
  packageDependency?: string | undefined;
  sourcingUrl?: string | undefined;
  [key: string]: unknown;
}

export interface AasMakingInstruction {
  step?: number | string | undefined;
  title?: string | undefined;
  instruction?: string | undefined;
  tools?: string[] | undefined;
  [key: string]: unknown;
}

export interface AasManifest {
  title?: string | undefined;
  globalAssetId?: string | undefined;
  assetKind?: string | undefined;
  scope?: string | undefined;
  license?: string | undefined;
  description?: string | undefined;
  author?: { name?: string | undefined; email?: string | undefined } | undefined;
  bom?: AasBomItem[] | undefined;
  makingInstructions?: AasMakingInstruction[] | undefined;
  variants?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface AasPackageViewerProps {
  viewConfig: {
    packageName: string;
    version: string;
    assetKind?: string | undefined;
    manifest?: AasManifest | undefined;
    cadUrl?: string | undefined;
    stepUrl?: string | undefined;
    cad?: unknown;
    variants?: string[] | undefined;
    instances?:
      | {
          serialNumber: string;
          variant?: string | undefined;
          status?: string | undefined;
          complianceStatus?: string | undefined;
          birthData?: Record<string, unknown> | undefined;
        }[]
      | undefined;
    [key: string]: unknown;
  };
  isFullScreen?: boolean | undefined;
}

export const AasPackageViewer: React.FC<AasPackageViewerProps> = ({ viewConfig, isFullScreen }) => {
  const [activeTab, setActiveTab] = useState<"nameplate" | "bom" | "cad" | "instructions" | "instances">("nameplate");
  const [selectedVariant, setSelectedVariant] = useState<string>(viewConfig.variants?.[0] || "default");
  const [copiedNpm, setCopiedNpm] = useState(false);

  const effectiveCadUrl =
    viewConfig.cadUrl || viewConfig.stepUrl || (typeof viewConfig.cad === "string" ? viewConfig.cad : undefined);

  useEffect(() => {
    window.__ARTIFACT_READY = true;
  }, []);

  const manifest: AasManifest = viewConfig.manifest || {};
  const bom: AasBomItem[] = manifest.bom || [];
  const instructions: AasMakingInstruction[] = manifest.makingInstructions || [];
  const variants = viewConfig.variants || Object.keys(manifest.variants || {});
  const instances = viewConfig.instances || [];

  const copyNpmCmd = () => {
    navigator.clipboard.writeText(`msx install ${viewConfig.packageName}@${viewConfig.version}`);
    setCopiedNpm(true);
    setTimeout(() => setCopiedNpm(false), 2000);
  };

  const exportAasxUrl = `/api/v1/libraries/${encodeURIComponent(viewConfig.packageName)}/${viewConfig.version}/export/aasx${selectedVariant !== "default" ? `?variant=${selectedVariant}` : ""}`;
  const exportOkhUrl = `/api/v1/libraries/${encodeURIComponent(viewConfig.packageName)}/${viewConfig.version}/export/okh${selectedVariant !== "default" ? `?variant=${selectedVariant}` : ""}`;
  const exportTgzUrl = `/api/v1/libraries/${encodeURIComponent(viewConfig.packageName)}/${viewConfig.version}/download`;

  return (
    <Box
      display="flex"
      flexDirection="column"
      bg="var(--color-canvas-subtle)"
      borderRadius="12px"
      border="1px solid var(--color-border-default)"
      overflow="hidden"
      height={isFullScreen ? "100%" : "440px"}
    >
      {/* ── Top Header Bar ────────────────────────────────────────── */}
      <Box
        px={3}
        py={isFullScreen ? 2 : 3}
        bg="var(--color-canvas-default)"
        borderBottom="1px solid var(--color-border-default)"
        display="flex"
        justifyContent="space-between"
        alignItems="center"
        flexWrap="wrap"
        gap={2}
      >
        <Box display="flex" alignItems="center" gap={2}>
          <Box p="6px" bg="rgba(139, 92, 246, 0.12)" borderRadius="8px">
            <PackageIcon size={16} fill="var(--color-accent-purple)" />
          </Box>
          <Box>
            <Box display="flex" alignItems="center" gap={2}>
              {!isFullScreen && (
                <Text fontSize={2} fontWeight="bold">
                  {manifest.title || viewConfig.packageName}
                </Text>
              )}
              <Text
                fontSize={1}
                px={2}
                py="2px"
                bg="var(--color-neutral-muted)"
                borderRadius="12px"
                color="var(--color-fg-muted)"
              >
                v{viewConfig.version}
              </Text>
              <Text
                fontSize={1}
                px={2}
                py="2px"
                bg="rgba(46, 160, 67, 0.15)"
                color="#2ea043"
                borderRadius="12px"
                fontWeight="bold"
              >
                IEC 63278 AAS
              </Text>
            </Box>
            <Text fontSize={1} color="var(--color-fg-muted)">
              {manifest.globalAssetId || `urn:modelscript:${viewConfig.packageName}`}
            </Text>
          </Box>
        </Box>

        {/* ── Action & Export Controls ─────────────────────────────── */}
        <Box display="flex" alignItems="center" gap={2}>
          {variants.length > 0 && (
            <select
              value={selectedVariant}
              onChange={(e) => setSelectedVariant(e.target.value)}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid var(--color-border-default)",
                background: "var(--color-canvas-default)",
                color: "var(--color-fg-default)",
                fontSize: "12px",
              }}
            >
              {variants.map((v) => (
                <option key={v} value={v}>
                  Variant: {v}
                </option>
              ))}
            </select>
          )}

          <Button size="small" onClick={copyNpmCmd} leadingVisual={copiedNpm ? CheckIcon : CopyIcon}>
            {copiedNpm ? "Copied!" : "msx install"}
          </Button>

          <Button size="small" as="a" href={exportAasxUrl} target="_blank" download leadingVisual={DownloadIcon}>
            Export .aasx
          </Button>

          <Button size="small" as="a" href={exportOkhUrl} target="_blank" leadingVisual={FileCodeIcon}>
            okh.json
          </Button>

          <Button size="small" as="a" href={exportTgzUrl} target="_blank" leadingVisual={DownloadIcon}>
            .tgz
          </Button>
        </Box>
      </Box>

      {/* ── Navigation Tabs ───────────────────────────────────────── */}
      <Box
        px={3}
        bg="var(--color-canvas-default)"
        borderBottom="1px solid var(--color-border-default)"
        display="flex"
        gap={3}
      >
        <TabButton active={activeTab === "nameplate"} onClick={() => setActiveTab("nameplate")}>
          🏷️ Digital Nameplate
        </TabButton>
        <TabButton active={activeTab === "bom"} onClick={() => setActiveTab("bom")}>
          📋 Bill of Materials ({bom.length})
        </TabButton>
        {effectiveCadUrl && (
          <TabButton active={activeTab === "cad"} onClick={() => setActiveTab("cad")}>
            📐 3D CAD & Geometry
          </TabButton>
        )}
        <TabButton active={activeTab === "instructions"} onClick={() => setActiveTab("instructions")}>
          🛠️ Making & Assembly
        </TabButton>
        <TabButton active={activeTab === "instances"} onClick={() => setActiveTab("instances")}>
          📱 Digital Twins ({instances.length})
        </TabButton>
      </Box>

      {/* ── Tab Contents ──────────────────────────────────────────── */}
      <Box flex={1} overflow="auto" p={3}>
        {activeTab === "nameplate" && (
          <Box display="flex" flexDirection="column" gap={3}>
            <SectionCard title="Asset Identification">
              <DataGrid>
                <DataRow label="Product Designation" value={manifest.title || viewConfig.packageName} />
                <DataRow label="Global Asset ID" value={manifest.globalAssetId || "N/A"} mono />
                <DataRow label="Asset Kind" value={viewConfig.assetKind || manifest.assetKind || "Not specified"} />
                <DataRow label="Package Scope" value={manifest.scope || "Global"} />
                <DataRow label="License" value={manifest.license || "UNLICENSED"} />
                <DataRow
                  label="Manufacturer / Author"
                  value={
                    manifest.author?.name
                      ? `${manifest.author.name} ${manifest.author.email ? `(${manifest.author.email})` : ""}`
                      : "Unknown"
                  }
                />
              </DataGrid>
            </SectionCard>

            <SectionCard title="Description & Function">
              <Text fontSize={2} color="var(--color-fg-muted)">
                {manifest.description || "No description provided for this cyber-physical system."}
              </Text>
            </SectionCard>
          </Box>
        )}

        {activeTab === "bom" && (
          <SectionCard title="Hierarchical Bill of Materials (BOM)">
            {bom.length === 0 ? (
              <Text color="var(--color-fg-muted)">No BOM items specified in manifest.</Text>
            ) : (
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                <thead>
                  <tr style={{ borderBottom: "2px solid var(--color-border-default)", textAlign: "left" }}>
                    <th style={{ padding: "8px" }}>Item Name</th>
                    <th style={{ padding: "8px" }}>Part Number</th>
                    <th style={{ padding: "8px" }}>Category</th>
                    <th style={{ padding: "8px" }}>Qty</th>
                    <th style={{ padding: "8px" }}>Package Dependency</th>
                    <th style={{ padding: "8px" }}>Sourcing</th>
                  </tr>
                </thead>
                <tbody>
                  {bom.map((item: AasBomItem, idx: number) => (
                    <tr key={idx} style={{ borderBottom: "1px solid var(--color-border-muted)" }}>
                      <td style={{ padding: "8px", fontWeight: "bold" }}>{item.name}</td>
                      <td style={{ padding: "8px", fontFamily: "monospace" }}>{item.partNumber || "—"}</td>
                      <td style={{ padding: "8px" }}>
                        <span
                          style={{
                            padding: "2px 8px",
                            borderRadius: "10px",
                            fontSize: "11px",
                            background: "rgba(139, 92, 246, 0.12)",
                            color: "var(--color-accent-purple)",
                          }}
                        >
                          {item.category || "part"}
                        </span>
                      </td>
                      <td style={{ padding: "8px" }}>{item.quantity || 1}</td>
                      <td style={{ padding: "8px", fontFamily: "monospace" }}>{item.packageDependency || "—"}</td>
                      <td style={{ padding: "8px" }}>
                        {sanitizeHttpUrl(item.sourcingUrl, {
                          allowRelative: true,
                          prependHttpsIfMissingScheme: true,
                        }) ? (
                          <a
                            href={sanitizeHttpUrl(item.sourcingUrl, {
                              allowRelative: true,
                              prependHttpsIfMissingScheme: true,
                            })}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: "var(--color-accent-cyan)" }}
                          >
                            Source Link ↗
                          </a>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </SectionCard>
        )}

        {activeTab === "cad" &&
          (effectiveCadUrl ? (
            <Box height="100%" minHeight="450px">
              <CadStepViewer viewConfig={{ url: effectiveCadUrl }} isFullScreen={isFullScreen} />
            </Box>
          ) : (
            <SectionCard title="3D CAD & Geometry">
              <Box p={4} textAlign="center" color="var(--color-fg-muted)">
                <Text>No 3D CAD or STEP model asset attached to this AAS package.</Text>
              </Box>
            </SectionCard>
          ))}

        {activeTab === "instructions" && (
          <SectionCard title="Assembly & Making Instructions (DIN SPEC 3105)">
            {instructions.length === 0 ? (
              <Text color="var(--color-fg-muted)">No assembly instructions defined.</Text>
            ) : (
              <Box display="flex" flexDirection="column" gap={3}>
                {instructions.map((step: AasMakingInstruction, idx: number) => (
                  <Box
                    key={idx}
                    p={3}
                    bg="var(--color-canvas-default)"
                    borderRadius="8px"
                    border="1px solid var(--color-border-muted)"
                    display="flex"
                    gap={3}
                  >
                    <Box
                      width="28px"
                      height="28px"
                      borderRadius="50%"
                      background="var(--gradient-cta)"
                      color="white"
                      display="flex"
                      alignItems="center"
                      justifyContent="center"
                      fontWeight="bold"
                    >
                      {step.step || idx + 1}
                    </Box>
                    <Box flex={1}>
                      {step.title && (
                        <Text fontWeight="bold" fontSize={2} display="block" mb={1}>
                          {step.title}
                        </Text>
                      )}
                      <Text fontSize={2}>{step.instruction}</Text>
                      {step.tools && step.tools.length > 0 && (
                        <Box mt={2} display="flex" alignItems="center" gap={1}>
                          <ToolsIcon size={14} fill="var(--color-fg-muted)" />
                          <Text fontSize={1} color="var(--color-fg-muted)">
                            Tools needed: {step.tools.join(", ")}
                          </Text>
                        </Box>
                      )}
                    </Box>
                  </Box>
                ))}
              </Box>
            )}
          </SectionCard>
        )}

        {activeTab === "instances" && (
          <SectionCard title="Serialized Instances & Manufacturing Birth Records">
            {instances.length === 0 ? (
              <Text color="var(--color-fg-muted)">
                No physical instances registered yet. Register serialized units via <code>POST /api/v1/instances</code>.
              </Text>
            ) : (
              <Box display="flex" flexDirection="column" gap={2}>
                {instances.map((inst, idx) => (
                  <Box
                    key={idx}
                    p={3}
                    bg="var(--color-canvas-default)"
                    borderRadius="8px"
                    border="1px solid var(--color-border-muted)"
                    display="flex"
                    justifyContent="space-between"
                    alignItems="center"
                  >
                    <Box>
                      <Text fontWeight="bold" fontFamily="monospace" fontSize={2}>
                        {inst.serialNumber}
                      </Text>
                      <Text fontSize={1} color="var(--color-fg-muted)" display="block">
                        Variant: {inst.variant || "Standard"}
                      </Text>
                    </Box>
                    <Box display="flex" gap={2} alignItems="center">
                      {(inst.status || inst.complianceStatus) && (
                        <span
                          style={{
                            padding: "4px 8px",
                            borderRadius: "6px",
                            fontSize: "11px",
                            background: "rgba(46, 160, 67, 0.15)",
                            color: "#2ea043",
                            fontWeight: "bold",
                          }}
                        >
                          {inst.status || inst.complianceStatus}
                        </span>
                      )}
                      <Button
                        size="small"
                        as="a"
                        href={`/api/v1/instances/${encodeURIComponent(inst.serialNumber)}/twin`}
                        target="_blank"
                      >
                        Digital Twin ↗
                      </Button>
                    </Box>
                  </Box>
                ))}
              </Box>
            )}
          </SectionCard>
        )}
      </Box>
    </Box>
  );
};

const TabButton: React.FC<{ active: boolean; onClick: () => void; children: React.ReactNode }> = ({
  active,
  onClick,
  children,
}) => (
  <button
    onClick={onClick}
    style={{
      background: "none",
      border: "none",
      padding: "10px 4px",
      fontSize: "13px",
      fontWeight: active ? 600 : 400,
      color: active ? "var(--color-fg-default)" : "var(--color-fg-muted)",
      borderBottom: active ? "2px solid var(--color-accent-purple)" : "2px solid transparent",
      cursor: "pointer",
    }}
  >
    {children}
  </button>
);

const SectionCard: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <Box bg="var(--color-canvas-default)" p={3} borderRadius="8px" border="1px solid var(--color-border-muted)">
    <Text fontSize={2} fontWeight="bold" display="block" mb={3}>
      {title}
    </Text>
    {children}
  </Box>
);

const DataGrid: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Box display="grid" gridTemplateColumns="180px 1fr" rowGap={2} fontSize="13px">
    {children}
  </Box>
);

const DataRow: React.FC<{ label: string; value: string; mono?: boolean | undefined }> = ({ label, value, mono }) => (
  <>
    <Text color="var(--color-fg-muted)">{label}:</Text>
    <Text fontWeight={mono ? "normal" : 500} fontFamily={mono ? "monospace" : "inherit"}>
      {value}
    </Text>
  </>
);

export default AasPackageViewer;
