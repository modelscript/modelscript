// SPDX-License-Identifier: AGPL-3.0-or-later
// Diagram layout, routing, and SVG rendering barrel exports (`@modelscript/std/diagram/index`).

export {
  DiagNodeKind,
  DiagEdgeKind,
  DiagramScene,
  diagNew,
  diagAddNode,
  diagAddEdge,
  diagPushWaypoint,
  diagInvertHexColor,
} from "./ir";

export {
  diagLayoutSugiyama,
  diagLayoutForce,
} from "./layout";

export {
  diagRouteOrthogonal,
} from "./routing";

export {
  diagRenderSvg,
} from "./svg";
