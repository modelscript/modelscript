// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/spice — Circuit Schematic Visualizer & SVG Renderer.
 *
 * Delegates to @modelscript/diagram's unified SPICE schematic builder & IEEE Std 315 SVG renderer.
 */

export {
  buildSpiceDiagram,
  buildSpiceDiagram as buildSpiceDiagramGraph,
  formatSpiceComponentValue,
  formatSpiceValue,
  renderSpiceSvg as renderSpiceSchematicSvg,
  renderSpiceSvg,
  type SpiceCircuitLike,
  type SpiceComponentLike,
  type SpiceDiagramCell,
  type SpiceDiagramGraph,
  type SpiceDiagramPort,
  type SpiceSourceSpecLike,
  type SpiceWaveformLike,
} from "@modelscript/diagram";
