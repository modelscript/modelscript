// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BrepSubShapeTopology, MateConnector } from "@modelscript/cad";
import type { ThreeEvent } from "@react-three/fiber";
import React from "react";

export interface CommitMatePayload {
  readonly kind: "fastened" | "revolute" | "slider" | "cylindrical" | "planar" | "ball" | "gear";
  readonly partA: string;
  readonly faceIdA: string;
  readonly partB: string;
  readonly faceIdB: string;
}

export interface MateOverlay3DProps {
  readonly active: boolean;
  readonly connectors: readonly MateConnector[];
  readonly pendingConnector: MateConnector | null;
  readonly sceneRadius: number;
  readonly onPickConnector: (connector: MateConnector) => void;
}

/**
 * Interactive Onshape-style Mate Connector 3D tri-axis target rings displayed
 * on planar/cylindrical sub-shape anchors when Mate mode is active.
 */
export const MateOverlay3D: React.FC<MateOverlay3DProps> = ({
  active,
  connectors,
  pendingConnector,
  sceneRadius,
  onPickConnector,
}) => {
  if (!active || connectors.length === 0) return null;
  const r = Math.max(0.4, sceneRadius * 0.032);

  return (
    <group data-testid="cad-mate-overlay-3d">
      {connectors.slice(0, 64).map((c) => {
        const isPicked = pendingConnector?.id === c.id;
        return (
          <mesh
            key={c.id}
            position={[c.origin[0], c.origin[1], c.origin[2]]}
            renderOrder={9}
            onClick={(e: ThreeEvent<MouseEvent>) => {
              e.stopPropagation();
              onPickConnector(c);
            }}
          >
            <sphereGeometry args={[isPicked ? r * 1.35 : r, 12, 12]} />
            <meshBasicMaterial color={isPicked ? "#f59e0b" : "#38bdf8"} transparent opacity={0.85} depthTest={false} />
          </mesh>
        );
      })}
    </group>
  );
};

export function collectMateConnectorsFromTopology(componentName: string, topo: BrepSubShapeTopology): MateConnector[] {
  const out: MateConnector[] = [];
  for (const f of topo.faces.slice(0, 24)) {
    out.push({
      id: `${componentName}.${f.id}`,
      partName: componentName,
      faceId: f.id,
      origin: f.centroid,
      normal: f.normal,
      xAxis: Math.abs(f.normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0],
    });
  }
  return out;
}
