// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildFactoryFloorplanSvg,
  buildUtilizationGanttSvg,
  type FactoryFloorplanSvgInput,
  type UtilizationGanttEntry,
} from "@modelscript/diagram";
import { getNonce } from "./utils/nonce.js";

export interface FactoryAnimationKeyframe {
  readonly timeSec: number;
  readonly entityId: string;
  readonly entityKind: "workpiece" | "agv" | "robot" | "station";
  readonly xMm: number;
  readonly yMm: number;
  readonly zMm?: number | undefined;
  readonly state?: string | undefined;
}

export interface FactoryStudioAnimationInput {
  readonly durationSec: number;
  readonly keyframes: readonly FactoryAnimationKeyframe[];
}

/**
 * Input payload for rendering the Digital Factory Twin Studio panel.
 */
export interface FactoryStudioPanelInput {
  readonly factoryId: string;
  readonly oee: number;
  readonly availability: number;
  readonly performance: number;
  readonly quality: number;
  readonly throughputPerHour: number;
  readonly peakPowerKw: number;
  readonly co2PerGoodPartKg: number;
  readonly bottleneckStationId: string;
  readonly floorplan: FactoryFloorplanSvgInput;
  readonly gantt: {
    readonly horizonSec: number;
    readonly stations: readonly UtilizationGanttEntry[];
  };
  readonly stationStats: readonly {
    readonly stationId: string;
    readonly busyFraction: number;
    readonly setupFraction: number;
    readonly downFraction: number;
    readonly partsProcessed: number;
    readonly energyKwh: number;
  }[];
  readonly theme?: "light" | "dark" | undefined;
  readonly animation?: FactoryStudioAnimationInput | undefined;
  readonly usdaPreview?: string | undefined;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function serializeSafeJson(payload: unknown): string {
  return JSON.stringify(payload).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

function formatPercent(value: number): string {
  const pct = value >= 0 && value <= 1 ? value * 100 : value;
  return `${pct.toFixed(1)}%`;
}

function renderStationRow(stat: FactoryStudioPanelInput["stationStats"][number], isBottleneck: boolean): string {
  const rowClass = isBottleneck ? ' class="bottleneck-row"' : "";
  const statusBadge = isBottleneck
    ? `<span class="status-badge status-bottleneck">BOTTLENECK</span>`
    : `<span class="status-badge status-normal">NORMAL</span>`;

  return (
    `<tr${rowClass} data-station-id="${escapeHtml(stat.stationId)}">` +
    `<td class="station-id">${escapeHtml(stat.stationId)}</td>` +
    `<td class="mono">${escapeHtml(formatPercent(stat.busyFraction))}</td>` +
    `<td class="mono">${escapeHtml(formatPercent(stat.setupFraction))}</td>` +
    `<td class="mono">${escapeHtml(formatPercent(stat.downFraction))}</td>` +
    `<td class="mono">${escapeHtml(String(stat.partsProcessed))}</td>` +
    `<td class="mono">${escapeHtml(stat.energyKwh.toFixed(2))} kWh</td>` +
    `<td>${statusBadge}</td>` +
    `</tr>`
  );
}

function buildViewportScript(): string {
  return `(function () {
  var dataEl = document.getElementById("factory-3d-data");
  var canvas = document.getElementById("factory-3d-canvas");
  if (!dataEl || !canvas) return;
  var ctx = canvas.getContext("2d");
  if (!ctx) return;

  var scene = JSON.parse(dataEl.textContent || "{}");
  var isLight = scene.theme === "light";
  var shell = scene.shell || { widthMm: 20000, depthMm: 12000, loadingDockMm: [1000, 6000, 0], shippingDockMm: [19000, 6000, 0] };
  var stations = Array.isArray(scene.stations) ? scene.stations : [];
  var robots = Array.isArray(scene.robots) ? scene.robots : [];
  var buffers = Array.isArray(scene.buffers) ? scene.buffers : [];
  var agvPaths = Array.isArray(scene.agvPaths) ? scene.agvPaths : [];
  var keyframes = Array.isArray(scene.keyframes) ? scene.keyframes : [];
  var durationSec = Number(scene.durationSec) > 0 ? Number(scene.durationSec) : 60;

  var tracks = {};
  for (var i = 0; i < keyframes.length; i++) {
    var kf = keyframes[i];
    if (!kf || !kf.entityId) continue;
    if (!tracks[kf.entityId]) tracks[kf.entityId] = [];
    tracks[kf.entityId].push(kf);
  }
  var trackIds = Object.keys(tracks);
  for (var ti = 0; ti < trackIds.length; ti++) {
    tracks[trackIds[ti]].sort(function (a, b) { return a.timeSec - b.timeSec; });
  }

  var btn3d = document.getElementById("btn-view-3d");
  var btn2d = document.getElementById("btn-view-2d");
  var panel3d = document.getElementById("view-3d-panel");
  var panel2d = document.getElementById("view-2d-panel");
  var btnReset = document.getElementById("btn-reset-camera");
  var btnPlay = document.getElementById("btn-play-pause");
  var scrubber = document.getElementById("timeline-scrubber");
  var readout = document.getElementById("timeline-readout");
  var speedButtons = document.querySelectorAll(".speed-btn");

  var defaultCam = {
    yaw: -0.68,
    pitch: 0.56,
    distance: Math.max(9000, Math.hypot(shell.widthMm || 20000, shell.depthMm || 12000) * 1.18),
    targetX: (shell.widthMm || 20000) * 0.5,
    targetY: (shell.depthMm || 12000) * 0.5,
    targetZ: 450
  };
  var cam = {
    yaw: defaultCam.yaw,
    pitch: defaultCam.pitch,
    distance: defaultCam.distance,
    targetX: defaultCam.targetX,
    targetY: defaultCam.targetY,
    targetZ: defaultCam.targetZ
  };

  var playing = keyframes.length > 0;
  var speed = 1;
  var currentTimeSec = 0;
  var lastFrameMs = 0;
  var dragging = false;
  var lastX = 0;
  var lastY = 0;

  function setActiveView(mode) {
    var show3d = mode === "3d";
    if (panel3d) panel3d.classList.toggle("view-hidden", !show3d);
    if (panel2d) panel2d.classList.toggle("view-hidden", show3d);
    if (btn3d) {
      btn3d.classList.toggle("is-active", show3d);
      btn3d.setAttribute("aria-pressed", show3d ? "true" : "false");
    }
    if (btn2d) {
      btn2d.classList.toggle("is-active", !show3d);
      btn2d.setAttribute("aria-pressed", !show3d ? "true" : "false");
    }
    if (show3d) drawFrame();
  }

  if (btn3d) btn3d.addEventListener("click", function () { setActiveView("3d"); });
  if (btn2d) btn2d.addEventListener("click", function () { setActiveView("2d"); });

  if (btnReset) {
    btnReset.addEventListener("click", function () {
      cam.yaw = defaultCam.yaw;
      cam.pitch = defaultCam.pitch;
      cam.distance = defaultCam.distance;
      cam.targetX = defaultCam.targetX;
      cam.targetY = defaultCam.targetY;
      cam.targetZ = defaultCam.targetZ;
      drawFrame();
    });
  }

  function updatePlayLabel() {
    if (btnPlay) {
      btnPlay.textContent = playing ? "Pause" : "Play";
      btnPlay.setAttribute("aria-pressed", playing ? "true" : "false");
    }
  }

  if (btnPlay) {
    btnPlay.addEventListener("click", function () {
      playing = !playing;
      lastFrameMs = 0;
      updatePlayLabel();
    });
  }

  for (var si = 0; si < speedButtons.length; si++) {
    speedButtons[si].addEventListener("click", function (ev) {
      var target = ev.currentTarget;
      var nextSpeed = Number(target.getAttribute("data-speed") || "1");
      if (nextSpeed > 0) speed = nextSpeed;
      for (var sj = 0; sj < speedButtons.length; sj++) {
        var active = speedButtons[sj] === target;
        speedButtons[sj].classList.toggle("is-active", active);
        speedButtons[sj].setAttribute("aria-pressed", active ? "true" : "false");
      }
    });
  }

  if (scrubber) {
    scrubber.max = String(durationSec);
    scrubber.step = String(Math.max(0.05, durationSec / 400));
    scrubber.addEventListener("input", function () {
      currentTimeSec = Number(scrubber.value) || 0;
      drawFrame();
    });
  }

  canvas.addEventListener("mousedown", function (ev) {
    dragging = true;
    lastX = ev.clientX;
    lastY = ev.clientY;
  });
  window.addEventListener("mousemove", function (ev) {
    if (!dragging) return;
    var dx = ev.clientX - lastX;
    var dy = ev.clientY - lastY;
    lastX = ev.clientX;
    lastY = ev.clientY;
    cam.yaw += dx * 0.0075;
    cam.pitch = Math.max(0.14, Math.min(1.42, cam.pitch + dy * 0.0075));
    drawFrame();
  });
  window.addEventListener("mouseup", function () {
    dragging = false;
  });
  canvas.addEventListener("wheel", function (ev) {
    ev.preventDefault();
    var factor = ev.deltaY > 0 ? 1.1 : 0.9;
    cam.distance = Math.max(2400, Math.min(80000, cam.distance * factor));
    drawFrame();
  }, { passive: false });

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function sampleTrack(list, tSec) {
    if (!list || list.length === 0) return null;
    if (tSec <= list[0].timeSec) {
      return {
        entityId: list[0].entityId,
        entityKind: list[0].entityKind,
        xMm: list[0].xMm,
        yMm: list[0].yMm,
        zMm: list[0].zMm || 0,
        state: list[0].state || ""
      };
    }
    var last = list[list.length - 1];
    if (tSec >= last.timeSec) {
      return {
        entityId: last.entityId,
        entityKind: last.entityKind,
        xMm: last.xMm,
        yMm: last.yMm,
        zMm: last.zMm || 0,
        state: last.state || ""
      };
    }
    for (var k = 0; k < list.length - 1; k++) {
      var a = list[k];
      var b = list[k + 1];
      if (tSec >= a.timeSec && tSec <= b.timeSec) {
        var span = b.timeSec - a.timeSec;
        var alpha = span > 1e-6 ? (tSec - a.timeSec) / span : 0;
        var az = a.zMm || 0;
        var bz = b.zMm || 0;
        return {
          entityId: a.entityId,
          entityKind: a.entityKind,
          xMm: a.xMm + (b.xMm - a.xMm) * alpha,
          yMm: a.yMm + (b.yMm - a.yMm) * alpha,
          zMm: az + (bz - az) * alpha,
          state: a.state || b.state || ""
        };
      }
    }
    return null;
  }

  function hexRgb(rgb, shade) {
    var r = Math.round(clamp(rgb[0] * shade, 0, 255));
    var g = Math.round(clamp(rgb[1] * shade, 0, 255));
    var b = Math.round(clamp(rgb[2] * shade, 0, 255));
    return "rgb(" + r + "," + g + "," + b + ")";
  }

  function stationHeightByKind(umpKind) {
    var k = String(umpKind || "").toLowerCase();
    if (k.indexOf("press") !== -1) return 3100;
    if (k.indexOf("furnace") !== -1) return 2250;
    if (k.indexOf("inspect") !== -1 || k.indexOf("cmm") !== -1) return 2100;
    if (k.indexOf("mill") !== -1 || k.indexOf("cnc") !== -1) return 2450;
    return 2000;
  }

  function stationPalette(umpKind, isBottleneck, stateStr, util) {
    if (isBottleneck) return [215, 68, 68];
    var s = String(stateStr || "").toUpperCase();
    if (s === "DOWN" || s === "BLOCKED") return [220, 75, 75];
    if (s === "SETUP") return [230, 160, 42];
    var k = String(umpKind || "").toLowerCase();
    if (k.indexOf("furnace") !== -1) return [64, 118, 178];
    if (k.indexOf("inspect") !== -1 || k.indexOf("cmm") !== -1) return [124, 146, 176];
    if (k.indexOf("press") !== -1) return [184, 72, 68];
    if (typeof util === "number" && util > 0.85) return [225, 145, 55];
    return [92, 138, 178];
  }

  function beaconColor(isBottleneck, stateStr, util) {
    var s = String(stateStr || "").toUpperCase();
    if (s === "DOWN" || s === "BLOCKED" || isBottleneck) return [248, 72, 72];
    if (s === "SETUP") return [245, 180, 40];
    if (s === "IDLE") return [148, 163, 184];
    if (typeof util === "number" && util < 0.05) return [148, 163, 184];
    return [52, 211, 112];
  }

  function drawFrame() {
    var w = canvas.width;
    var h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = isLight ? "#f1f5f9" : "#0b1220";
    ctx.fillRect(0, 0, w, h);

    var cosYaw = Math.cos(cam.yaw);
    var sinYaw = Math.sin(cam.yaw);
    var cosPitch = Math.cos(cam.pitch);
    var sinPitch = Math.sin(cam.pitch);

    var eyeX = cam.targetX + cam.distance * cosPitch * cosYaw;
    var eyeY = cam.targetY + cam.distance * cosPitch * sinYaw;
    var eyeZ = cam.targetZ + cam.distance * sinPitch;

    var fx = cam.targetX - eyeX;
    var fy = cam.targetY - eyeY;
    var fz = cam.targetZ - eyeZ;
    var fLen = Math.hypot(fx, fy, fz) || 1;
    fx /= fLen; fy /= fLen; fz /= fLen;

    // right = normalize(forward x upZ)
    var rx = fy;
    var ry = -fx;
    var rz = 0;
    var rLen = Math.hypot(rx, ry) || 1;
    rx /= rLen; ry /= rLen;

    // camUp = right x forward
    var ux = ry * fz - rz * fy;
    var uy = rz * fx - rx * fz;
    var uz = rx * fy - ry * fx;

    var focal = Math.min(w, h) * 1.12;
    var lightDir = [0.42, -0.52, 0.74];
    var lLen = Math.hypot(lightDir[0], lightDir[1], lightDir[2]);
    lightDir[0] /= lLen; lightDir[1] /= lLen; lightDir[2] /= lLen;

    function project(pt) {
      var dx = pt[0] - eyeX;
      var dy = pt[1] - eyeY;
      var dz = pt[2] - eyeZ;
      var cx = dx * rx + dy * ry + dz * rz;
      var cy = dx * ux + dy * uy + dz * uz;
      var cz = dx * fx + dy * fy + dz * fz;
      if (cz < 60) return null;
      var s = focal / cz;
      return [w * 0.5 + cx * s, h * 0.5 - cy * s, cz];
    }

    var drawQueue = [];
    var labels = [];

    function pushPoly(pts3d, rgb, normal, strokeCss, lineW) {
      var proj = [];
      var depthSum = 0;
      for (var p = 0; p < pts3d.length; p++) {
        var pr = project(pts3d[p]);
        if (!pr) return;
        proj.push(pr);
        depthSum += pr[2];
      }
      var ndotl = normal[0] * lightDir[0] + normal[1] * lightDir[1] + normal[2] * lightDir[2];
      var shade = 0.52 + 0.48 * Math.max(0, ndotl);
      drawQueue.push({
        kind: "poly",
        depth: depthSum / pts3d.length,
        pts: proj,
        fill: hexRgb(rgb, shade),
        stroke: strokeCss || null,
        lineW: lineW || 1
      });
    }

    function pushLine(a3, b3, strokeCss, lineW, dashed) {
      var pa = project(a3);
      var pb = project(b3);
      if (!pa || !pb) return;
      drawQueue.push({
        kind: "line",
        depth: (pa[2] + pb[2]) * 0.5,
        a: pa,
        b: pb,
        stroke: strokeCss,
        lineW: lineW || 1.5,
        dashed: !!dashed
      });
    }

    function pushBox(cx, cy, z0, sx, sy, sz, rgb, strokeCss) {
      var hx = sx * 0.5;
      var hy = sy * 0.5;
      var z1 = z0 + sz;
      var p000 = [cx - hx, cy - hy, z0];
      var p100 = [cx + hx, cy - hy, z0];
      var p110 = [cx + hx, cy + hy, z0];
      var p010 = [cx - hx, cy + hy, z0];
      var p001 = [cx - hx, cy - hy, z1];
      var p101 = [cx + hx, cy - hy, z1];
      var p111 = [cx + hx, cy + hy, z1];
      var p011 = [cx - hx, cy + hy, z1];
      var edge = strokeCss || (isLight ? "rgba(15,23,42,0.22)" : "rgba(15,23,42,0.45)");
      pushPoly([p001, p101, p111, p011], rgb, [0, 0, 1], edge, 1);
      pushPoly([p000, p100, p101, p001], rgb, [0, -1, 0], edge, 1);
      pushPoly([p100, p110, p111, p101], rgb, [1, 0, 0], edge, 1);
      pushPoly([p110, p010, p011, p111], rgb, [0, 1, 0], edge, 1);
      pushPoly([p010, p000, p001, p011], rgb, [-1, 0, 0], edge, 1);
    }

    function pushCylinder(cx, cy, z0, rad, sz, segs, rgb) {
      var z1 = z0 + sz;
      var topPts = [];
      for (var i = 0; i < segs; i++) {
        var a0 = (i / segs) * Math.PI * 2;
        var a1 = ((i + 1) / segs) * Math.PI * 2;
        var x0 = cx + Math.cos(a0) * rad;
        var y0 = cy + Math.sin(a0) * rad;
        var x1 = cx + Math.cos(a1) * rad;
        var y1 = cy + Math.sin(a1) * rad;
        topPts.push([x0, y0, z1]);
        var am = (a0 + a1) * 0.5;
        pushPoly(
          [[x0, y0, z0], [x1, y1, z0], [x1, y1, z1], [x0, y0, z1]],
          rgb,
          [Math.cos(am), Math.sin(am), 0],
          null,
          0
        );
      }
      pushPoly(topPts, rgb, [0, 0, 1], null, 0);
    }

    function pushRing(cx, cy, z, rad, segs, strokeCss, lineW, dashed) {
      for (var i = 0; i < segs; i++) {
        var a0 = (i / segs) * Math.PI * 2;
        var a1 = ((i + 1) / segs) * Math.PI * 2;
        pushLine(
          [cx + Math.cos(a0) * rad, cy + Math.sin(a0) * rad, z],
          [cx + Math.cos(a1) * rad, cy + Math.sin(a1) * rad, z],
          strokeCss,
          lineW,
          dashed
        );
      }
    }

    // 1. Factory Floor Slab + Grid
    var sw = shell.widthMm || 20000;
    var sd = shell.depthMm || 12000;
    var floorRgb = isLight ? [226, 232, 240] : [30, 41, 59];
    var floorBorder = isLight ? "#64748b" : "#475569";
    var pFloor = [project([0, 0, 0]), project([sw, 0, 0]), project([sw, sd, 0]), project([0, sd, 0])];
    if (pFloor[0] && pFloor[1] && pFloor[2] && pFloor[3]) {
      ctx.beginPath();
      ctx.moveTo(pFloor[0][0], pFloor[0][1]);
      ctx.lineTo(pFloor[1][0], pFloor[1][1]);
      ctx.lineTo(pFloor[2][0], pFloor[2][1]);
      ctx.lineTo(pFloor[3][0], pFloor[3][1]);
      ctx.closePath();
      ctx.fillStyle = hexRgb(floorRgb, 0.92);
      ctx.fill();
      ctx.strokeStyle = floorBorder;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    var gridCss = isLight ? "rgba(100,116,139,0.22)" : "rgba(148,163,184,0.16)";
    for (var gx = 2000; gx < sw; gx += 2000) {
      var ga = project([gx, 0, 2]);
      var gb = project([gx, sd, 2]);
      if (ga && gb) {
        ctx.beginPath();
        ctx.moveTo(ga[0], ga[1]);
        ctx.lineTo(gb[0], gb[1]);
        ctx.strokeStyle = gridCss;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
    for (var gy = 2000; gy < sd; gy += 2000) {
      var gc = project([0, gy, 2]);
      var gd = project([sw, gy, 2]);
      if (gc && gd) {
        ctx.beginPath();
        ctx.moveTo(gc[0], gc[1]);
        ctx.lineTo(gd[0], gd[1]);
        ctx.strokeStyle = gridCss;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    // 2. Loading & Shipping Docks
    if (shell.loadingDockMm) {
      pushBox(shell.loadingDockMm[0], shell.loadingDockMm[1], 0, 1400, 1800, 120, [34, 197, 94], "#16a34a");
      var ldLbl = project([shell.loadingDockMm[0], shell.loadingDockMm[1], 420]);
      if (ldLbl) labels.push({ x: ldLbl[0], y: ldLbl[1], text: "LOAD DOCK", color: isLight ? "#15803d" : "#4ade80" });
    }
    if (shell.shippingDockMm) {
      pushBox(shell.shippingDockMm[0], shell.shippingDockMm[1], 0, 1400, 1800, 120, [59, 130, 246], "#2563eb");
      var sdLbl = project([shell.shippingDockMm[0], shell.shippingDockMm[1], 420]);
      if (sdLbl) labels.push({ x: sdLbl[0], y: sdLbl[1], text: "SHIP DOCK", color: isLight ? "#1d4ed8" : "#60a5fa" });
    }

    // 3. AGV Guidepaths
    var agvPathCss = isLight ? "#d97706" : "#facc15";
    for (var ai = 0; ai < agvPaths.length; ai++) {
      var wps = agvPaths[ai].waypointsMm || [];
      for (var wi = 0; wi < wps.length - 1; wi++) {
        pushLine([wps[wi][0], wps[wi][1], 18], [wps[wi + 1][0], wps[wi + 1][1], 18], agvPathCss, 2.2, true);
      }
    }

    // 4. WIP Buffers
    for (var bi = 0; bi < buffers.length; bi++) {
      var buf = buffers[bi];
      pushBox(buf.positionMm[0], buf.positionMm[1], 0, buf.widthMm, buf.depthMm, 520, [148, 163, 184], "#64748b");
      var bLbl = project([buf.positionMm[0], buf.positionMm[1], 720]);
      if (bLbl) labels.push({ x: bLbl[0], y: bLbl[1], text: buf.bufferId, color: isLight ? "#334155" : "#cbd5e1" });
    }

    // Collect live animated entities at currentTimeSec
    var liveEntities = [];
    var liveStationStates = {};
    var liveRobotTargets = {};
    for (var li = 0; li < trackIds.length; li++) {
      var sample = sampleTrack(tracks[trackIds[li]], currentTimeSec);
      if (!sample) continue;
      if (sample.entityKind === "station") {
        liveStationStates[sample.entityId] = sample.state;
      } else if (sample.entityKind === "robot") {
        liveRobotTargets[sample.entityId] = sample;
      } else {
        liveEntities.push(sample);
      }
    }

    // 5. Stations (3D Enclosures, Gantry, Status Beacon, Bottleneck Highlight)
    for (var sti = 0; sti < stations.length; sti++) {
      var st = stations[sti];
      var sx = st.positionMm[0];
      var sy = st.positionMm[1];
      var sz = st.positionMm[2] || 0;
      var stH = stationHeightByKind(st.umpKind);
      var isBn = st.instanceId === scene.bottleneckStationId;
      var stState = liveStationStates[st.instanceId] || "";
      var bodyRgb = stationPalette(st.umpKind, isBn, stState, st.utilization);
      var bcnRgb = beaconColor(isBn, stState, st.utilization);

      // Base + main enclosure
      pushBox(sx, sy, sz, st.widthMm, st.depthMm, Math.round(stH * 0.2), [45, 55, 72], null);
      pushBox(
        sx,
        sy,
        sz + Math.round(stH * 0.2),
        st.widthMm * 0.92,
        st.depthMm * 0.9,
        Math.round(stH * 0.68),
        bodyRgb,
        isBn ? "#ef4444" : null
      );
      // Gantry / roof cap
      pushBox(
        sx,
        sy,
        sz + Math.round(stH * 0.88),
        st.widthMm * 0.72,
        st.depthMm * 0.36,
        Math.round(stH * 0.14),
        [165, 175, 188],
        null
      );
      // Status beacon mast & bulb
      var bx = sx + st.widthMm * 0.38;
      var by = sy - st.depthMm * 0.38;
      pushCylinder(bx, by, sz + stH, 55, 280, 8, bcnRgb);

      if (isBn) {
        var pad = 220;
        var bw = st.widthMm * 0.5 + pad;
        var bd = st.depthMm * 0.5 + pad;
        var bnCss = "#ef4444";
        pushLine([sx - bw, sy - bd, 25], [sx + bw, sy - bd, 25], bnCss, 3, false);
        pushLine([sx + bw, sy - bd, 25], [sx + bw, sy + bd, 25], bnCss, 3, false);
        pushLine([sx + bw, sy + bd, 25], [sx - bw, sy + bd, 25], bnCss, 3, false);
        pushLine([sx - bw, sy + bd, 25], [sx - bw, sy - bd, 25], bnCss, 3, false);
      }

      var sLbl = project([sx, sy, sz + stH + 540]);
      if (sLbl) {
        labels.push({
          x: sLbl[0],
          y: sLbl[1],
          text: isBn ? st.label + " [BOTTLENECK]" : st.label,
          color: isBn ? (isLight ? "#dc2626" : "#fca5a5") : (isLight ? "#0f172a" : "#f8fafc")
        });
      }
    }

    // 6. Articulated 6-DOF Robot Arms
    for (var ri = 0; ri < robots.length; ri++) {
      var rb = robots[ri];
      var rbx = rb.positionMm[0];
      var rby = rb.positionMm[1];
      var rbz = rb.positionMm[2] || 0;
      var reach = rb.reachRadiusMm || 1600;

      pushRing(rbx, rby, 15, reach, 24, isLight ? "rgba(234,88,12,0.5)" : "rgba(251,146,60,0.55)", 1.5, true);
      pushCylinder(rbx, rby, rbz, 280, 450, 10, [55, 65, 81]);
      pushCylinder(rbx, rby, rbz + 450, 210, 240, 10, [234, 98, 28]);

      var rTarget = liveRobotTargets[rb.robotId];
      var tx = rTarget ? rTarget.xMm : rbx + Math.cos(currentTimeSec * 1.4 + ri) * reach * 0.62;
      var ty = rTarget ? rTarget.yMm : rby + Math.sin(currentTimeSec * 1.4 + ri) * reach * 0.62;
      var tz = rTarget ? (rTarget.zMm || 650) : 720 + Math.abs(Math.sin(currentTimeSec * 2.1 + ri)) * 380;

      var sPt = [rbx, rby, rbz + 580];
      var dx = tx - sPt[0];
      var dy = ty - sPt[1];
      var dz = (tz + 180) - sPt[2];
      var rHoriz = Math.hypot(dx, dy);
      var l2 = reach * 0.56;
      var l3 = reach * 0.52;
      var dClamped = Math.min(l2 + l3 - 10, Math.max(Math.abs(l2 - l3) + 10, Math.hypot(rHoriz, dz)));
      var j1 = rHoriz > 1e-3 ? Math.atan2(dy, dx) : 0;
      var alpha = Math.atan2(dz, rHoriz);
      var cosBeta = clamp((dClamped * dClamped + l2 * l2 - l3 * l3) / (2 * l2 * dClamped), -1, 1);
      var beta = Math.acos(cosBeta);
      var theta2 = alpha + beta;

      var elbowPt = [
        sPt[0] + l2 * Math.cos(theta2) * Math.cos(j1),
        sPt[1] + l2 * Math.cos(theta2) * Math.sin(j1),
        sPt[2] + l2 * Math.sin(theta2)
      ];
      var wristPt = [tx, ty, tz + 160];
      var eePt = [tx, ty, tz];

      pushLine(sPt, elbowPt, "#f97316", 8, false);
      pushLine(elbowPt, wristPt, "#fb923c", 6, false);
      pushLine(wristPt, eePt, "#cbd5e1", 4, false);
      pushBox(eePt[0], eePt[1], eePt[2] - 40, 140, 140, 80, [226, 232, 240], "#334155");
    }

    // 7. Animated Workpieces & AGVs
    for (var ei = 0; ei < liveEntities.length; ei++) {
      var ent = liveEntities[ei];
      if (ent.entityKind === "agv") {
        pushBox(ent.xMm, ent.yMm, ent.zMm || 0, 1150, 820, 220, [30, 41, 59], null);
        pushBox(ent.xMm, ent.yMm, (ent.zMm || 0) + 220, 1080, 760, 160, [20, 184, 166], "#0f766e");
        var agvLbl = project([ent.xMm, ent.yMm, (ent.zMm || 0) + 520]);
        if (agvLbl) labels.push({ x: agvLbl[0], y: agvLbl[1], text: ent.entityId, color: "#2dd4bf" });
      } else {
        var wpZ = ent.zMm || 850;
        pushBox(ent.xMm, ent.yMm, wpZ, 360, 280, 200, [245, 196, 66], "#b45309");
      }
    }

    // Painter's depth sort (far -> near)
    drawQueue.sort(function (a, b) { return b.depth - a.depth; });
    for (var qi = 0; qi < drawQueue.length; qi++) {
      var item = drawQueue[qi];
      if (item.kind === "line") {
        ctx.save();
        if (item.dashed) ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(item.a[0], item.a[1]);
        ctx.lineTo(item.b[0], item.b[1]);
        ctx.strokeStyle = item.stroke;
        ctx.lineWidth = item.lineW;
        ctx.lineCap = "round";
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.moveTo(item.pts[0][0], item.pts[0][1]);
        for (var pi = 1; pi < item.pts.length; pi++) {
          ctx.lineTo(item.pts[pi][0], item.pts[pi][1]);
        }
        ctx.closePath();
        ctx.fillStyle = item.fill;
        ctx.fill();
        if (item.stroke) {
          ctx.strokeStyle = item.stroke;
          ctx.lineWidth = item.lineW;
          ctx.stroke();
        }
      }
    }

    // Crisp floating labels
    ctx.font = "600 11px ui-monospace, SFMono-Regular, monospace";
    ctx.textAlign = "center";
    for (var lbi = 0; lbi < labels.length; lbi++) {
      var lb = labels[lbi];
      ctx.fillStyle = isLight ? "rgba(255,255,255,0.82)" : "rgba(15,23,42,0.82)";
      var tw = ctx.measureText(lb.text).width + 10;
      ctx.fillRect(lb.x - tw * 0.5, lb.y - 12, tw, 16);
      ctx.fillStyle = lb.color;
      ctx.fillText(lb.text, lb.x, lb.y);
    }

    if (scrubber) scrubber.value = String(currentTimeSec.toFixed(2));
    if (readout) readout.textContent = currentTimeSec.toFixed(1) + " / " + durationSec.toFixed(1) + " s";
  }

  function tick(nowMs) {
    if (playing) {
      if (lastFrameMs > 0) {
        var dtSec = Math.min(0.1, (nowMs - lastFrameMs) * 0.001) * speed;
        currentTimeSec = (currentTimeSec + dtSec) % durationSec;
      }
      lastFrameMs = nowMs;
      drawFrame();
    }
    window.requestAnimationFrame(tick);
  }

  updatePlayLabel();
  drawFrame();
  window.requestAnimationFrame(tick);
})();`;
}

/**
 * Renders a self-contained HTML Studio panel containing OEE / Availability / Performance /
 * Quality / Throughput / Peak kW / CO2 KPI cards, a **2D Floorplan / 3D Viewport** switcher
 * with an interactive HTML5 Canvas 3D Factory Viewport, embedded 2D Factory Floorplan SVG,
 * embedded Utilization Gantt SVG, and a bottleneck & station utilization table.
 */
export function renderFactoryStudioPanelHtml(input: FactoryStudioPanelInput): string {
  const nonce = getNonce();
  const theme = input.theme === "light" ? "light" : "dark";
  const floorplanSvg = buildFactoryFloorplanSvg({
    ...input.floorplan,
    theme,
  });
  const ganttSvg = buildUtilizationGanttSvg({
    horizonSec: input.gantt.horizonSec,
    stations: input.gantt.stations,
    theme,
  });

  const isLight = theme === "light";
  const bg = isLight ? "#ffffff" : "#0f172a";
  const surface = isLight ? "#f8fafc" : "#1e293b";
  const border = isLight ? "#cbd5e1" : "#334155";
  const fg = isLight ? "#0f172a" : "#f8fafc";
  const muted = isLight ? "#475569" : "#94a3b8";
  const bottleneckBg = isLight ? "rgba(220, 38, 38, 0.08)" : "rgba(248, 113, 113, 0.14)";
  const bottleneckAccent = isLight ? "#dc2626" : "#f87171";
  const accentBg = isLight ? "#2563eb" : "#3b82f6";

  const rowsHtml = input.stationStats.map((stat) =>
    renderStationRow(stat, stat.stationId === input.bottleneckStationId),
  );
  const emptyRow = `<tr><td colspan="7" class="empty-cell">No station utilization statistics available.</td></tr>`;

  const durationSec = input.animation?.durationSec ?? input.gantt.horizonSec;
  const scenePayload = {
    theme,
    bottleneckStationId: input.bottleneckStationId,
    shell: input.floorplan.shell,
    stations: input.floorplan.stations,
    robots: input.floorplan.robots ?? [],
    buffers: input.floorplan.buffers ?? [],
    agvPaths: input.floorplan.agvPaths ?? [],
    durationSec,
    keyframes: input.animation?.keyframes ?? [],
  };

  const usdaSection =
    input.usdaPreview && input.usdaPreview.trim().length > 0
      ? `\n  <details class="section-card usda-preview-card">\n    <summary class="section-title usda-summary">OpenUSD (.usda) Stage Preview</summary>\n    <pre class="usda-code">${escapeHtml(input.usdaPreview)}</pre>\n  </details>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(input.factoryId)} — Factory Twin Studio</title>
  <style>
    :root {
      color-scheme: ${theme};
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 24px;
      background: ${bg};
      color: ${fg};
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.45;
    }
    .panel-header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 14px;
      margin-bottom: 18px;
    }
    .factory-title {
      font-size: 18px;
      font-weight: 700;
      margin: 0 0 4px;
    }
    .factory-sub {
      color: ${muted};
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11.5px;
    }
    .metrics-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 18px;
    }
    .metric-card {
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 8px;
      padding: 10px 14px;
      min-width: 132px;
    }
    .metric-label {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${muted};
      margin-bottom: 3px;
    }
    .metric-value {
      font-size: 15px;
      font-weight: 700;
    }
    .section-card {
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 18px;
    }
    .section-header-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }
    .section-title {
      font-size: 13px;
      font-weight: 600;
      margin: 0 0 12px;
    }
    .section-header-row .section-title {
      margin: 0;
    }
    .view-switcher {
      display: inline-flex;
      gap: 4px;
      background: ${bg};
      border: 1px solid ${border};
      border-radius: 7px;
      padding: 3px;
    }
    .view-tab, .ctrl-btn, .speed-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: ${muted};
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 11px;
      border-radius: 5px;
      cursor: pointer;
    }
    .view-tab.is-active, .speed-btn.is-active {
      background: ${accentBg};
      color: #ffffff;
    }
    .ctrl-btn {
      background: ${bg};
      border-color: ${border};
      color: ${fg};
    }
    .ctrl-btn:hover, .view-tab:hover, .speed-btn:hover {
      border-color: ${accentBg};
    }
    .view-hidden {
      display: none;
    }
    .viewport-wrap {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    #factory-3d-canvas {
      width: 100%;
      height: auto;
      max-height: 540px;
      border-radius: 8px;
      border: 1px solid ${border};
      cursor: grab;
      display: block;
    }
    #factory-3d-canvas:active {
      cursor: grabbing;
    }
    .viewport-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 7px;
      background: ${bg};
      border: 1px solid ${border};
    }
    .ctrl-group {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .scrubber-group {
      flex: 1 1 240px;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    #timeline-scrubber {
      flex: 1;
      accent-color: ${accentBg};
    }
    .viewport-hint {
      font-size: 11px;
      color: ${muted};
    }
    .diagram-scroll {
      overflow-x: auto;
      border-radius: 6px;
    }
    .diagram-scroll svg {
      display: block;
      max-width: 100%;
      height: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid ${border};
    }
    th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: ${muted};
      font-weight: 600;
    }
    tbody tr:last-child td { border-bottom: none; }
    tr.bottleneck-row {
      background: ${bottleneckBg};
    }
    tr.bottleneck-row td:first-child {
      border-left: 3px solid ${bottleneckAccent};
    }
    .station-id {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-weight: 600;
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
    }
    .status-badge {
      display: inline-block;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      letter-spacing: 0.03em;
    }
    .status-normal {
      background: rgba(22, 163, 74, 0.16);
      color: ${isLight ? "#15803d" : "#4ade80"};
      border: 1px solid rgba(22, 163, 74, 0.45);
    }
    .status-bottleneck {
      background: rgba(220, 38, 38, 0.16);
      color: ${isLight ? "#b91c1c" : "#f87171"};
      border: 1px solid rgba(220, 38, 38, 0.45);
    }
    .empty-cell {
      text-align: center;
      color: ${muted};
      padding: 18px;
    }
    .usda-summary {
      cursor: pointer;
      margin: 0;
    }
    .usda-code {
      margin: 12px 0 0;
      padding: 12px;
      border-radius: 6px;
      background: ${bg};
      border: 1px solid ${border};
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11.5px;
      overflow-x: auto;
      max-height: 320px;
    }
  </style>
</head>
<body>
  <header class="panel-header">
    <div>
      <h1 class="factory-title">${escapeHtml(input.factoryId)} — Factory Twin Studio</h1>
      <div class="factory-sub">Bottleneck Station: ${escapeHtml(input.bottleneckStationId)} · Horizon: ${input.gantt.horizonSec.toFixed(0)} s</div>
    </div>
  </header>

  <section class="metrics-row" aria-label="Factory Performance KPIs">
    <div class="metric-card">
      <div class="metric-label">OEE</div>
      <div class="metric-value">${escapeHtml(formatPercent(input.oee))}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Availability</div>
      <div class="metric-value">${escapeHtml(formatPercent(input.availability))}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Performance</div>
      <div class="metric-value">${escapeHtml(formatPercent(input.performance))}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Quality</div>
      <div class="metric-value">${escapeHtml(formatPercent(input.quality))}</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Throughput</div>
      <div class="metric-value">${escapeHtml(input.throughputPerHour.toFixed(1))} parts/hr</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Peak Power</div>
      <div class="metric-value">${escapeHtml(input.peakPowerKw.toFixed(1))} kW</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">CO2 / Good Part</div>
      <div class="metric-value">${escapeHtml(input.co2PerGoodPartKg.toFixed(2))} kg</div>
    </div>
  </section>

  <section class="section-card">
    <div class="section-header-row">
      <h2 class="section-title">Factory Spatial Twin</h2>
      <div class="view-switcher" role="tablist" aria-label="Factory Layout View Switcher">
        <button type="button" class="view-tab is-active" id="btn-view-3d" data-view="3d" aria-pressed="true">3D Viewport</button>
        <button type="button" class="view-tab" id="btn-view-2d" data-view="2d" aria-pressed="false">2D Floorplan</button>
      </div>
    </div>

    <div id="view-3d-panel" class="viewport-wrap">
      <canvas id="factory-3d-canvas" width="960" height="500" aria-label="Interactive 3D Factory Viewport"></canvas>
      <div class="viewport-controls">
        <div class="ctrl-group">
          <button type="button" class="ctrl-btn" id="btn-play-pause" aria-pressed="false">Play</button>
          <button type="button" class="speed-btn is-active" data-speed="1" aria-pressed="true">1x</button>
          <button type="button" class="speed-btn" data-speed="5" aria-pressed="false">5x</button>
          <button type="button" class="speed-btn" data-speed="20" aria-pressed="false">20x</button>
          <button type="button" class="ctrl-btn" id="btn-reset-camera">Reset Camera</button>
        </div>
        <div class="scrubber-group">
          <input id="timeline-scrubber" type="range" min="0" max="${durationSec.toFixed(2)}" step="0.1" value="0" aria-label="Simulation Timeline Scrubber" />
          <span class="mono" id="timeline-readout">0.0 / ${durationSec.toFixed(1)} s</span>
        </div>
        <div class="viewport-hint">Drag to orbit · Scroll to zoom</div>
      </div>
    </div>

    <div id="view-2d-panel" class="view-hidden">
      <div class="diagram-scroll">${floorplanSvg}</div>
    </div>
  </section>

  <section class="section-card">
    <h2 class="section-title">Station Utilization Gantt</h2>
    <div class="diagram-scroll">${ganttSvg}</div>
  </section>

  <section class="section-card">
    <h2 class="section-title">Bottleneck &amp; Station Utilization</h2>
    <table>
      <thead>
        <tr>
          <th>Station</th>
          <th>Busy</th>
          <th>Setup</th>
          <th>Down</th>
          <th>Parts Processed</th>
          <th>Energy</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml.length > 0 ? rowsHtml.join("\n        ") : emptyRow}
      </tbody>
    </table>
  </section>${usdaSection}

  <script id="factory-3d-data" type="application/json">${serializeSafeJson(scenePayload)}</script>
  <script nonce="${nonce}">${buildViewportScript()}</script>
</body>
</html>`;
}
