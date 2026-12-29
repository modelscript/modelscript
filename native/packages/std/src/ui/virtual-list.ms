// SPDX-License-Identifier: AGPL-3.0-or-later
// Integer-only windowed virtual list range calculation and container rendering (`@modelscript/std/ui/virtual-list`).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MsxChild, VNode, msx, msxChild, msxProp } from "./vnode";

export struct VirtualRange {
  startIndex: i32;
  endIndex: i32;
  offsetTopPx: i32;
  totalHeightPx: i32;
  visibleCount: i32;
}

export function computeVirtualRange(
  totalCount: i32,
  rowHeightPx: i32,
  viewportHeightPx: i32,
  scrollTopPx: i32,
  overscan: i32
): VirtualRange {
  if (totalCount <= 0 || rowHeightPx <= 0 || viewportHeightPx <= 0) {
    return VirtualRange {
      startIndex: 0,
      endIndex: 0,
      offsetTopPx: 0,
      totalHeightPx: 0,
      visibleCount: 0,
    };
  }

  let safeOverscan: i32 = overscan if overscan > 0 else 0;
  let totalHeight64: i64 = (totalCount as i64) * (rowHeightPx as i64);
  let maxI32: i64 = 2147483647 as i64;
  let totalHeightPx: i32 = (totalHeight64 if totalHeight64 <= maxI32 else maxI32) as i32;
  let maxScroll64: i64 = (totalHeight64 - (viewportHeightPx as i64)) if totalHeight64 > (viewportHeightPx as i64) else (0 as i64);

  let clampedScroll64: i64 = scrollTopPx as i64;
  if (clampedScroll64 < (0 as i64)) clampedScroll64 = 0 as i64;
  if (clampedScroll64 > maxScroll64) clampedScroll64 = maxScroll64;

  let firstVisible: i32 = (clampedScroll64 / (rowHeightPx as i64)) as i32;
  let rowsInView: i32 = (((viewportHeightPx as i64) + (rowHeightPx as i64) - (1 as i64)) / (rowHeightPx as i64)) as i32;
  if (rowsInView < 1) rowsInView = 1;

  let startIndex: i32 = firstVisible - safeOverscan;
  if (startIndex < 0) startIndex = 0;

  let endIndex: i32 = firstVisible + rowsInView + safeOverscan;
  if (endIndex > totalCount) endIndex = totalCount;
  if (endIndex < startIndex) endIndex = startIndex;

  let offsetTop64: i64 = (startIndex as i64) * (rowHeightPx as i64);
  let offsetTopPx: i32 = (offsetTop64 if offsetTop64 <= maxI32 else maxI32) as i32;
  let visibleCount: i32 = endIndex - startIndex;

  return VirtualRange {
    startIndex: startIndex,
    endIndex: endIndex,
    offsetTopPx: offsetTopPx,
    totalHeightPx: totalHeightPx,
    visibleCount: visibleCount,
  };
}

function buildPxStyle(prefix: String, px: i32, suffix: String): String {
  let buf = new ByteBuffer(prefix.len + suffix.len + 16);
  buf.writeView(prefix);
  buf.writeDecimalI32(px);
  buf.writeView(suffix);
  return buf.toView();
}

export function renderVirtualContainer(range: VirtualRange, rows: MsxChild?): VNode {
  let outerStyle = buildPxStyle("position:relative;overflow-y:auto;height:", range.totalHeightPx, "px;");
  let innerStyle = buildPxStyle("position:absolute;top:", range.offsetTopPx, "px;left:0;right:0;");
  let inner = msx("div", msxProp("style", innerStyle, null), rows);
  return msx("div", msxProp("style", outerStyle, null), msxChild(inner, null));
}
