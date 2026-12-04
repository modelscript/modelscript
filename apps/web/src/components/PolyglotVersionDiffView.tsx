// SPDX-License-Identifier: AGPL-3.0-or-later

import Spinner from "@modelscript/editor/internal/Spinner";
import {
  AlertIcon,
  CheckIcon,
  DiffAddedIcon,
  DiffModifiedIcon,
  DiffRemovedIcon,
  EyeIcon,
  GitCompareIcon,
  PackageIcon,
} from "@primer/octicons-react";
import { Button, Flash, Label, Select } from "@primer/react";
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import styled from "styled-components";
import { comparePackageVersions, type VersionComparisonResult } from "../api";
import { encodePackagePath } from "../util/url";
import { CadDiffViewer } from "./artifacts/CadDiffViewer";

interface PolyglotVersionDiffViewProps {
  packageName: string;
  currentVersion: string;
  allVersions: string[];
}

const DiffContainer = styled.div`
  display: flex;
  flex-direction: column;
  gap: 20px;
`;

const HeaderCard = styled.div`
  background: var(--ms-bg-elv);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-lg, 12px);
  padding: 16px 20px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
`;

const VersionSelectGroup = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-secondary);
`;

const MetricsRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
`;

const SectionCard = styled.div`
  background: var(--ms-bg-elv);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-lg, 12px);
  overflow: hidden;
`;

const SectionHeader = styled.div`
  padding: 12px 16px;
  background: var(--ms-bg-alt);
  border-bottom: 1px solid var(--ms-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-primary);
`;

const DiffItemRow = styled.div`
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;

  &:last-child {
    border-bottom: none;
  }
`;

const ParamChangeTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  margin-top: 6px;
  font-size: 12px;

  th {
    text-align: left;
    padding: 6px 10px;
    color: var(--color-text-secondary);
    font-weight: 600;
    border-bottom: 1px solid var(--color-border);
  }

  td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--color-border-subtle);
  }

  tr:last-child td {
    border-bottom: none;
  }
`;

const OldValue = styled.span`
  color: var(--ms-status-fail-fg);
  text-decoration: line-through;
  background: var(--ms-status-fail-bg);
  padding: 2px 6px;
  border-radius: 4px;
`;

const NewValue = styled.span`
  color: var(--ms-status-pass-fg);
  font-weight: 600;
  background: var(--ms-status-pass-bg);
  padding: 2px 6px;
  border-radius: 4px;
`;

export const PolyglotVersionDiffView: React.FC<PolyglotVersionDiffViewProps> = ({
  packageName,
  currentVersion,
  allVersions,
}) => {
  // Default base to previous version if available, or first version
  const sortedVersions = [...allVersions];
  const currentIndex = sortedVersions.indexOf(currentVersion);
  const defaultBase =
    currentIndex > 0
      ? sortedVersions[currentIndex - 1]!
      : sortedVersions.length > 1
        ? sortedVersions[0] === currentVersion
          ? sortedVersions[1]!
          : sortedVersions[0]!
        : currentVersion;

  const [baseVersion, setBaseVersion] = useState<string>(defaultBase);
  const [headVersion, setHeadVersion] = useState<string>(currentVersion);
  const [loading, setLoading] = useState<boolean>(false);
  const [diff, setDiff] = useState<VersionComparisonResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeCadDiffFile, setActiveCadDiffFile] = useState<string | null>(null);

  useEffect(() => {
    if (!packageName || !baseVersion || !headVersion) return;
    if (baseVersion === headVersion) {
      setDiff(null);
      setError(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);

    comparePackageVersions(packageName, baseVersion, headVersion)
      .then((data) => {
        if (active) {
          setDiff(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err?.response?.data?.error || err.message || "Failed to compare versions");
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [packageName, baseVersion, headVersion]);

  return (
    <DiffContainer>
      {/* ── Version Selector Header ── */}
      <HeaderCard>
        <VersionSelectGroup>
          <GitCompareIcon size={18} />
          <span>Base version:</span>
          <Select
            size="small"
            aria-label="Base version"
            value={baseVersion}
            onChange={(e) => setBaseVersion(e.target.value)}
          >
            {allVersions.map((v) => (
              <Select.Option key={v} value={v}>
                v{v}
              </Select.Option>
            ))}
          </Select>
          <Button
            size="small"
            variant="invisible"
            title="Swap Base and Head versions"
            onClick={() => {
              setBaseVersion(headVersion);
              setHeadVersion(baseVersion);
            }}
          >
            Swap Versions (⇄)
          </Button>
          <span>Head version:</span>
          <Select
            size="small"
            aria-label="Head version"
            value={headVersion}
            onChange={(e) => setHeadVersion(e.target.value)}
          >
            {allVersions.map((v) => (
              <Select.Option key={v} value={v}>
                v{v}
              </Select.Option>
            ))}
          </Select>
        </VersionSelectGroup>

        {diff && (
          <MetricsRow>
            {diff.classes.added.length > 0 && (
              <Label variant="success">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <DiffAddedIcon size={12} /> +{diff.classes.added.length} classes
                </span>
              </Label>
            )}
            {diff.classes.removed.length > 0 && (
              <Label variant="danger">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <DiffRemovedIcon size={12} /> -{diff.classes.removed.length} classes
                </span>
              </Label>
            )}
            {diff.classes.modified.length > 0 && (
              <Label variant="attention">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <DiffModifiedIcon size={12} /> {diff.classes.modified.length} modified
                </span>
              </Label>
            )}
            {diff.cadChanges.length > 0 && (
              <Label variant="accent">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <PackageIcon size={12} /> {diff.cadChanges.length} CAD models
                </span>
              </Label>
            )}
            {diff.parityDrift.length > 0 && (
              <Label variant="attention">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <AlertIcon size={12} /> {diff.parityDrift.length} unit shifts
                </span>
              </Label>
            )}
            {diff.breakingChanges && diff.breakingChanges.length > 0 && (
              <Label variant="danger">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <AlertIcon size={12} /> {diff.breakingChanges.length} breaking changes
                </span>
              </Label>
            )}
          </MetricsRow>
        )}
      </HeaderCard>

      {/* ── Same version banner ── */}
      {baseVersion === headVersion && (
        <Flash variant="default">
          Selected versions are identical (v{baseVersion}). Select two different releases above to view the polyglot
          delta.
        </Flash>
      )}

      {/* ── Loading state ── */}
      {loading && (
        <div style={{ display: "flex", justifyContent: "center", alignItems: "center", padding: 60, gap: 12 }}>
          <Spinner size="medium" />
          <span style={{ fontSize: 14, color: "var(--color-text-secondary)" }}>
            Computing polyglot AST and CAD geometry diff...
          </span>
        </div>
      )}

      {/* ── Error state ── */}
      {error && <Flash variant="danger">{error}</Flash>}

      {/* ── Breaking Changes & Plug-Compatibility Inspector ── */}
      {diff && diff.breakingChanges && diff.breakingChanges.length > 0 && (
        <SectionCard style={{ borderColor: "var(--ms-status-fail-border)" }}>
          <SectionHeader style={{ background: "var(--ms-status-fail-bg)", color: "var(--ms-status-fail-fg)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <AlertIcon size={16} fill="var(--ms-status-fail-fg)" />
              <span style={{ fontWeight: 700 }}>Breaking Changes &amp; Plug-Compatibility Delta</span>
            </div>
            <Label variant="danger">{diff.breakingChanges.length} breaking</Label>
          </SectionHeader>
          <div style={{ display: "flex", flexDirection: "column" }}>
            {diff.breakingChanges.map((bc, idx) => (
              <DiffItemRow key={idx} style={{ background: "var(--ms-status-fail-bg)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Label
                    variant={bc.category === "connector_incompatible" ? "danger" : "attention"}
                    style={{ textTransform: "uppercase", fontSize: 10 }}
                  >
                    {bc.category === "connector_incompatible"
                      ? "Connector Incompatible"
                      : bc.category === "causality_drift"
                        ? "Causality Inverted"
                        : "Class Removed"}
                  </Label>
                  <code style={{ fontWeight: 600, fontSize: 13, color: "var(--color-text-heading)" }}>
                    {bc.className}
                    {bc.componentName ? `.${bc.componentName}` : ""}
                  </code>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--color-text-secondary)", marginTop: 2 }}>{bc.message}</div>
              </DiffItemRow>
            ))}
          </div>
        </SectionCard>
      )}

      {/* ── Physical Parameter Unit Drift Matrix ── */}
      {diff && diff.parityDrift.length > 0 && (
        <SectionCard style={{ borderColor: "var(--ms-status-warn-border)" }}>
          <SectionHeader style={{ background: "var(--ms-status-warn-bg)", color: "var(--ms-status-warn-fg)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <AlertIcon size={16} fill="var(--ms-status-warn-fg)" />
              <span style={{ fontWeight: 700 }}>Physical Parameter Unit Drift Matrix</span>
            </div>
            <Label variant="attention">{diff.parityDrift.length} parameter shifts</Label>
          </SectionHeader>
          <ParamChangeTable>
            <thead>
              <tr>
                <th>Component / Parameter</th>
                <th>Base Release (v{baseVersion})</th>
                <th>Head Release (v{headVersion})</th>
                <th>Dimensional Conversion Guidance</th>
              </tr>
            </thead>
            <tbody>
              {diff.parityDrift.map((p, idx) => (
                <tr key={idx}>
                  <td>
                    <code>
                      {p.className}.{p.parameter}
                    </code>
                  </td>
                  <td>
                    <OldValue>{p.oldUnit}</OldValue>
                  </td>
                  <td>
                    <NewValue>{p.newUnit}</NewValue>
                  </td>
                  <td style={{ color: "var(--color-text-secondary)", fontSize: 11.5 }}>
                    {p.conversionHint ? (
                      <span style={{ color: "var(--ms-status-warn-fg)", fontWeight: 600 }}>{p.conversionHint}</span>
                    ) : (
                      "Verify dimensional balance in connecting equations"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </ParamChangeTable>
        </SectionCard>
      )}

      {/* ── Physical Classes & Parameter Drift ── */}
      {diff && (
        <SectionCard>
          <SectionHeader>
            <span>Physical Equations & Component Parameters</span>
            <Label variant="secondary">
              {diff.classes.added.length + diff.classes.removed.length + diff.classes.modified.length} changes
            </Label>
          </SectionHeader>

          {diff.classes.added.length === 0 &&
          diff.classes.removed.length === 0 &&
          diff.classes.modified.length === 0 ? (
            <div style={{ padding: 24, textAlign: "center", color: "var(--color-text-secondary)", fontSize: 13 }}>
              <CheckIcon size={16} style={{ color: "var(--color-success-fg)", marginRight: 6 }} />
              No equation or parameter changes between these versions.
            </div>
          ) : (
            <>
              {diff.classes.modified.map((cls) => (
                <DiffItemRow key={cls.name}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <DiffModifiedIcon size={16} style={{ color: "var(--color-attention-fg, #bf8700)" }} />
                    <Link
                      to={`/packages/${packageName}/${headVersion}/classes/${encodeURIComponent(cls.name)}`}
                      style={{ fontSize: 14, fontWeight: 600, color: "var(--color-accent-fg)", textDecoration: "none" }}
                    >
                      {cls.name}
                    </Link>
                    <Label variant="accent">{cls.kind}</Label>
                  </div>
                  <ParamChangeTable>
                    <thead>
                      <tr>
                        <th>Parameter</th>
                        <th>v{baseVersion} (Old)</th>
                        <th>v{headVersion} (New)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cls.parameterChanges.map((param) => (
                        <tr key={param.name}>
                          <td>
                            <code>{param.name}</code>
                          </td>
                          <td>
                            <OldValue>{param.old !== null ? String(param.old) : "None"}</OldValue>
                          </td>
                          <td>
                            <NewValue>{param.new !== null ? String(param.new) : "None"}</NewValue>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </ParamChangeTable>
                </DiffItemRow>
              ))}

              {diff.classes.added.map((cls) => (
                <DiffItemRow key={cls.name}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <DiffAddedIcon size={16} style={{ color: "var(--color-success-fg, #2da44e)" }} />
                    <Link
                      to={`/packages/${packageName}/${headVersion}/classes/${encodeURIComponent(cls.name)}`}
                      style={{ fontSize: 14, fontWeight: 600, color: "var(--color-accent-fg)", textDecoration: "none" }}
                    >
                      {cls.name}
                    </Link>
                    <Label variant="success">Added</Label>
                    <Label variant="accent">{cls.kind}</Label>
                    {cls.description && (
                      <span style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{cls.description}</span>
                    )}
                  </div>
                </DiffItemRow>
              ))}

              {diff.classes.removed.map((cls) => (
                <DiffItemRow key={cls.name}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <DiffRemovedIcon size={16} style={{ color: "var(--color-danger-fg, #cf222e)" }} />
                    <strong style={{ fontSize: 14 }}>{cls.name}</strong>
                    <Label variant="danger">Removed</Label>
                    <Label variant="accent">{cls.kind}</Label>
                    {cls.description && (
                      <span style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{cls.description}</span>
                    )}
                  </div>
                </DiffItemRow>
              ))}
            </>
          )}
        </SectionCard>
      )}

      {/* ── 3D CAD Geometry & Volume Drift ── */}
      {diff && diff.cadChanges.length > 0 && (
        <SectionCard>
          <SectionHeader>
            <span>3D CAD Assemblies & B-Rep Volume Drift</span>
            <Label variant="secondary">{diff.cadChanges.length} files</Label>
          </SectionHeader>

          {diff.cadChanges.map((cad) => (
            <DiffItemRow key={cad.file}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <PackageIcon size={16} style={{ color: "var(--color-accent-fg)" }} />
                  <code>{cad.file}</code>
                  {cad.status === "added" && <Label variant="success">New CAD Model</Label>}
                  {cad.status === "removed" && <Label variant="danger">Deleted CAD Model</Label>}
                  {cad.status === "modified" && <Label variant="attention">Geometry Modified</Label>}
                  {cad.status === "unchanged" && <Label variant="secondary">Identical Geometry</Label>}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  {cad.volumeDeltaPercent !== undefined && (
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      {cad.volumeDeltaPercent > 0 ? (
                        <span style={{ color: "var(--color-success-fg, #2da44e)" }}>
                          +{cad.volumeDeltaPercent}% volume expansion
                        </span>
                      ) : (
                        <span style={{ color: "var(--color-attention-fg, #bf8700)" }}>
                          {cad.volumeDeltaPercent}% lightweighting
                        </span>
                      )}
                    </div>
                  )}
                  <Button
                    size="small"
                    variant={activeCadDiffFile === cad.file ? "primary" : "default"}
                    onClick={() => setActiveCadDiffFile(activeCadDiffFile === cad.file ? null : cad.file)}
                    sx={{ fontSize: 12 }}
                  >
                    <EyeIcon size={14} /> {activeCadDiffFile === cad.file ? "Hide 3D Diff" : "Inspect 3D Diff"}
                  </Button>
                </div>
              </div>

              {activeCadDiffFile === cad.file && (
                <div style={{ marginTop: 12 }}>
                  <CadDiffViewer
                    baseMeshUrl={`/api/v1/libraries/${encodePackagePath(packageName)}/${encodeURIComponent(baseVersion)}/cad-mesh/${cad.file}`}
                    headMeshUrl={`/api/v1/libraries/${encodePackagePath(packageName)}/${encodeURIComponent(headVersion)}/cad-mesh/${cad.file}`}
                    fileName={cad.file}
                    baseVersion={baseVersion}
                    headVersion={headVersion}
                    height={480}
                    onClose={() => setActiveCadDiffFile(null)}
                  />
                </div>
              )}
            </DiffItemRow>
          ))}
        </SectionCard>
      )}
    </DiffContainer>
  );
};
