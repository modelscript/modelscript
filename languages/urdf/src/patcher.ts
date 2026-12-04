// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstDocumentSession, CstTransaction, CstXmlAdapter } from "@modelscript/dsl/unparser";
import { getXmlWasmParser } from "@modelscript/dsl/xml";

export interface UrdfTransformEdit {
  mode: "translate" | "rotate" | "scale";
  delta?: [number, number, number] | undefined;
  newPosition?: [number, number, number] | undefined;
  newRotation?: [number, number, number] | undefined;
  linkName?: string | undefined;
  visualIndex?: number | undefined;
}

export interface UrdfPatchResult {
  applied: boolean;
  updatedSource: string;
  replacedRange?: { startOffset: number; endOffset: number } | undefined;
  newText?: string | undefined;
  locked?: boolean | undefined;
  lockReason?: string | undefined;
}

const DEG2RAD = Math.PI / 180;

function formatUrdfNum(v: number): string {
  const rounded = Number(v.toFixed(4));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function formatUrdfVec3(v: [number, number, number]): string {
  return `${formatUrdfNum(v[0])} ${formatUrdfNum(v[1])} ${formatUrdfNum(v[2])}`;
}

function parseVec3Attr(raw: string | undefined): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
    return [parts[0]!, parts[1]!, parts[2]!];
  }
  return [0, 0, 0];
}

function resolveLinkAndVisualIndex(
  componentName: string,
  edit: UrdfTransformEdit,
): { linkName: string; visualIndex: number } {
  if (edit.linkName) {
    return { linkName: edit.linkName, visualIndex: edit.visualIndex ?? 0 };
  }
  const hashIdx = componentName.lastIndexOf("#");
  if (hashIdx > 0) {
    const parsedIdx = Number.parseInt(componentName.slice(hashIdx + 1), 10);
    if (Number.isFinite(parsedIdx) && parsedIdx >= 0) {
      return { linkName: componentName.slice(0, hashIdx), visualIndex: edit.visualIndex ?? parsedIdx };
    }
  }
  return { linkName: componentName, visualIndex: edit.visualIndex ?? 0 };
}

/**
 * Applies a 3D gizmo translate or rotate edit back into a URDF XML document's
 * `<origin xyz="..." rpy="..."/>` on the owning `<joint>` or `<visual>` element.
 */
export function patchUrdfOriginTransform(
  source: string,
  componentName: string,
  edit: UrdfTransformEdit,
): UrdfPatchResult {
  if (!source.trim() || !componentName.trim()) {
    return { applied: false, updatedSource: source };
  }

  if (edit.mode === "scale") {
    return {
      applied: false,
      updatedSource: source,
      locked: true,
      lockReason: "URDF link scaling is not supported via gizmo; edit <geometry> dimensions in source.",
    };
  }

  const { linkName, visualIndex } = resolveLinkAndVisualIndex(componentName.trim(), edit);

  let parser: unknown = null;
  try {
    parser = getXmlWasmParser();
  } catch {
    parser = null;
  }

  const session = new CstDocumentSession({
    uri: "file:///robot.urdf",
    text: source,
    parser: parser as never,
    xmlFallback: true,
  });

  try {
    const root = session.rootNode;
    if (!root) {
      return { applied: false, updatedSource: source };
    }

    // 1. Prefer the <joint> whose <child link="<linkName>"/> drives this link.
    const jointEls = CstXmlAdapter.findElements(root, source, (_n, t) => t.toLowerCase() === "joint");
    let targetEl = jointEls.find((jEl) => {
      const children = CstXmlAdapter.getChildElements(jEl);
      const childTag = children.find((c) => CstXmlAdapter.getTagName(c, source)?.toLowerCase() === "child");
      return childTag && CstXmlAdapter.getAttribute(childTag, "link", source, false)?.value === linkName;
    });

    // 2. Fallback for root links (no parent joint): target the link's visual element.
    if (!targetEl) {
      const linkEls = CstXmlAdapter.findElements(root, source, (_n, t) => t.toLowerCase() === "link");
      const linkEl = linkEls.find((lEl) => CstXmlAdapter.getAttribute(lEl, "name", source, false)?.value === linkName);
      if (linkEl) {
        const visuals = CstXmlAdapter.getChildElements(linkEl).filter(
          (c) => CstXmlAdapter.getTagName(c, source)?.toLowerCase() === "visual",
        );
        targetEl = visuals[visualIndex] ?? visuals[0] ?? linkEl;
      }
    }

    if (!targetEl) {
      return { applied: false, updatedSource: source };
    }

    const tx = new CstTransaction(session);
    const originEl = CstXmlAdapter.getChildElements(targetEl).find(
      (c) => CstXmlAdapter.getTagName(c, source)?.toLowerCase() === "origin",
    );

    if (edit.mode === "translate") {
      // Three.js Y-up (dx, dy, dz) -> URDF Z-up (dx, -dz, dy)
      if (originEl) {
        const curXyz = parseVec3Attr(CstXmlAdapter.getAttribute(originEl, "xyz", source, false)?.value);
        const nextXyz: [number, number, number] = edit.delta
          ? [curXyz[0] + edit.delta[0], curXyz[1] - edit.delta[2], curXyz[2] + edit.delta[1]]
          : edit.newPosition
            ? [edit.newPosition[0], -edit.newPosition[2], edit.newPosition[1]]
            : curXyz;
        CstXmlAdapter.setAttribute(tx, originEl, "xyz", formatUrdfVec3(nextXyz));
      } else {
        const d = edit.delta ?? edit.newPosition ?? [0, 0, 0];
        const nextXyz: [number, number, number] = [d[0], -d[2], d[1]];
        CstXmlAdapter.appendChild(tx, targetEl, `<origin xyz="${formatUrdfVec3(nextXyz)}" rpy="0 0 0"/>`);
      }
    } else if (edit.mode === "rotate") {
      if (originEl) {
        const curRpy = parseVec3Attr(CstXmlAdapter.getAttribute(originEl, "rpy", source, false)?.value);
        const nextRpy: [number, number, number] = edit.delta
          ? [
              curRpy[0] + edit.delta[0] * DEG2RAD,
              curRpy[1] - edit.delta[2] * DEG2RAD,
              curRpy[2] + edit.delta[1] * DEG2RAD,
            ]
          : edit.newRotation
            ? [edit.newRotation[0] * DEG2RAD, -edit.newRotation[2] * DEG2RAD, edit.newRotation[1] * DEG2RAD]
            : curRpy;
        CstXmlAdapter.setAttribute(tx, originEl, "rpy", formatUrdfVec3(nextRpy));
      } else {
        const r = edit.delta ?? edit.newRotation ?? [0, 0, 0];
        const nextRpy: [number, number, number] = [r[0] * DEG2RAD, -r[2] * DEG2RAD, r[1] * DEG2RAD];
        CstXmlAdapter.appendChild(tx, targetEl, `<origin xyz="0 0 0" rpy="${formatUrdfVec3(nextRpy)}"/>`);
      }
    }

    const updatedSource = tx.commit().applyToString(source);
    return {
      applied: updatedSource !== source,
      updatedSource,
    };
  } finally {
    session.dispose();
  }
}
