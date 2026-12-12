// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  computeGeoTileGrid,
  DEFAULT_GEO_MAP_CONFIG,
  inferBounds4326FromCoordinates,
  projectCoordToWebMercator,
  type GeoMapConfig,
  type GeoMapMode,
  type GeoMapStyle,
} from "@modelscript/diagram/geo-map-config";
import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { useEditorI18n } from "../util/i18n-context";

export interface Epanet3dNodeInput {
  id: string;
  kind: "Junction" | "Reservoir" | "Tank";
  x: number;
  y: number;
  elevation: number;
  pressure?: number | undefined;
}

export interface Epanet3dPipeInput {
  id: string;
  node1: string;
  node2: string;
}

export interface Epanet3dGlobeViewProps {
  nodes: Epanet3dNodeInput[];
  pipes: Epanet3dPipeInput[];
  colorMode: "dark" | "light";
}

export const Epanet3dGlobeView: React.FC<Epanet3dGlobeViewProps> = ({ nodes, pipes, colorMode }) => {
  const { t } = useEditorI18n();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [geoConfig, setGeoConfig] = useState<GeoMapConfig>(() => ({
    ...DEFAULT_GEO_MAP_CONFIG,
    style: "satellite",
  }));
  const [showHgl, setShowHgl] = useState(false);
  const [exaggeration, setExaggeration] = useState(2.0);

  useEffect(() => {
    const container = mountRef.current;
    if (!container || nodes.length === 0) return;

    const width = Math.max(300, container.clientWidth);
    const height = Math.max(300, container.clientHeight);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(colorMode === "dark" ? 0x070b14 : 0xdbeafe);
    scene.fog = new THREE.FogExp2(colorMode === "dark" ? 0x070b14 : 0xdbeafe, 0.008);

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 500);
    camera.position.set(0, 22, 24);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.48;
    controls.minDistance = 4;
    controls.maxDistance = 120;
    controls.screenSpacePanning = false;

    const ambient = new THREE.AmbientLight(0xffffff, 1.15);
    scene.add(ambient);
    const sun = new THREE.DirectionalLight(0xfffbeb, 1.25);
    sun.position.set(25, 40, 20);
    scene.add(sun);

    // Project nodes into Web Mercator space so 3D terrain & pipes align 1:1 with XYZ tiles
    const mercNodes = nodes.map((n) => {
      const { mx, my } = projectCoordToWebMercator(n.x, n.y);
      return { ...n, mx, my: -my };
    });

    // Compute world bounds in Mercator space
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    for (const n of mercNodes) {
      if (n.mx < minX) minX = n.mx;
      if (n.mx > maxX) maxX = n.mx;
      if (n.my < minY) minY = n.my;
      if (n.my > maxY) maxY = n.my;
      if (n.elevation < minZ) minZ = n.elevation;
      if (n.elevation > maxZ) maxZ = n.elevation;
    }
    const spanX = Math.max(1e-7, maxX - minX);
    const spanY = Math.max(1e-7, maxY - minY);
    const spanXY = Math.max(spanX, spanY);
    const spanZ = Math.max(5, maxZ - minZ);
    const worldSize = 26;
    const scaleXY = worldSize / spanXY;
    const scaleZ = (exaggeration * 2.0) / spanZ;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;

    const toWorld = (mx: number, my: number, z: number) =>
      new THREE.Vector3((mx - cx) * scaleXY, (z - minZ) * scaleZ, -(my - cy) * scaleXY);

    // 1. Subdivided 3D Terrain Mesh with IDW elevation
    const padSpan = spanXY * 1.18;
    const segs = 64;
    const terrainGeo = new THREE.PlaneGeometry(padSpan * scaleXY, padSpan * scaleXY, segs, segs);
    terrainGeo.rotateX(-Math.PI / 2);
    const posAttr = terrainGeo.attributes.position as THREE.BufferAttribute;
    const epsSmooth = Math.pow(spanXY * 0.015, 2);
    const sampleTerrainElev = (mx: number, my: number) => {
      let wSum = 0;
      let zSum = 0;
      for (const n of mercNodes) {
        const d2 = (mx - n.mx) * (mx - n.mx) + (my - n.my) * (my - n.my) + epsSmooth;
        const w = 1 / d2;
        wSum += w;
        zSum += w * n.elevation;
      }
      return wSum > 0 ? zSum / wSum : minZ;
    };
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i) / scaleXY + cx;
      const vy = -posAttr.getZ(i) / scaleXY + cy;
      const elev = sampleTerrainElev(vx, vy);
      posAttr.setY(i, (elev - minZ) * scaleZ);
    }
    terrainGeo.computeVertexNormals();

    const terrainMat = new THREE.MeshStandardMaterial({
      color: geoConfig.mode === "offline-vector" ? (colorMode === "dark" ? 0x1e293b : 0xcbd5e1) : 0xffffff,
      roughness: 0.88,
      metalness: 0.05,
      wireframe: false,
    });
    const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    scene.add(terrainMesh);

    // Subtle wireframe overlay for elevation readability
    const wireMat = new THREE.MeshBasicMaterial({
      color: colorMode === "dark" ? 0x38bdf8 : 0x0284c7,
      wireframe: true,
      transparent: true,
      opacity: 0.12,
    });
    scene.add(new THREE.Mesh(terrainGeo, wireMat));

    // Composite satellite/street XYZ tiles onto a crisp 2048x2048 CanvasTexture draped on terrainMesh
    let disposed = false;
    if (geoConfig.mode !== "offline-vector") {
      const b4326 = inferBounds4326FromCoordinates(nodes.map((n) => ({ x: n.x, y: n.y })));
      if (b4326) {
        const texSize = 2048;
        const padPx = Math.round(texSize * (0.18 / 1.18) * 0.5);
        const tiles = computeGeoTileGrid(b4326, texSize, texSize, geoConfig, padPx);
        if (tiles.length > 0) {
          const canvas = document.createElement("canvas");
          canvas.width = texSize;
          canvas.height = texSize;
          const ctx2d = canvas.getContext("2d");
          if (ctx2d) {
            ctx2d.fillStyle = colorMode === "dark" ? "#0f172a" : "#e2e8f0";
            ctx2d.fillRect(0, 0, texSize, texSize);
            const tex = new THREE.CanvasTexture(canvas);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
            terrainMat.map = tex;
            terrainMat.needsUpdate = true;
            for (const t of tiles) {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.onload = () => {
                if (disposed) return;
                ctx2d.drawImage(img, t.x, t.y, t.width, t.height);
                tex.needsUpdate = true;
              };
              img.src = t.url;
            }
          }
        }
      }
    }

    // 2. Nodes (Reservoirs, Tanks, Pressure-colored Junctions seated flush on terrain)
    const nodePosMap = new Map<string, THREE.Vector3>();
    const juncPts: typeof mercNodes = [];
    for (const n of mercNodes) {
      const groundElev = sampleTerrainElev(n.mx, n.my);
      const p = toWorld(n.mx, n.my, groundElev);
      nodePosMap.set(n.id.toLowerCase(), p);
      if (n.kind === "Reservoir") {
        const box = new THREE.Mesh(
          new THREE.BoxGeometry(0.45, 0.35, 0.45),
          new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.3 }),
        );
        box.position.copy(p).add(new THREE.Vector3(0, 0.18, 0));
        scene.add(box);
      } else if (n.kind === "Tank") {
        const cyl = new THREE.Mesh(
          new THREE.CylinderGeometry(0.26, 0.26, 0.55, 16),
          new THREE.MeshStandardMaterial({ color: 0x0d9488, roughness: 0.3 }),
        );
        cyl.position.copy(p).add(new THREE.Vector3(0, 0.28, 0));
        scene.add(cyl);
      } else {
        juncPts.push(n);
      }
    }

    if (juncPts.length > 0) {
      const sphereGeo = new THREE.SphereGeometry(0.055, 10, 10);
      const sphereMat = new THREE.MeshStandardMaterial({ roughness: 0.35 });
      const inst = new THREE.InstancedMesh(sphereGeo, sphereMat, juncPts.length);
      const dummy = new THREE.Object3D();
      const col = new THREE.Color();
      for (let i = 0; i < juncPts.length; i++) {
        const j = juncPts[i]!;
        const p = nodePosMap.get(j.id.toLowerCase())!;
        dummy.position.copy(p).add(new THREE.Vector3(0, 0.06, 0));
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        const pr = j.pressure ?? 25;
        col.setHex(pr < 15 ? 0xef4444 : pr < 35 ? 0xf59e0b : pr < 70 ? 0x22c55e : 0x38bdf8);
        inst.setColorAt(i, col);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      scene.add(inst);
    }

    // 3. 3D Pipes (Terrain-following subdivided cylinders balanced with node spheres)
    const pipeSegments: Array<{ a: THREE.Vector3; b: THREE.Vector3 }> = [];
    for (const pipe of pipes) {
      const nA = mercNodes.find((n) => n.id.toLowerCase() === pipe.node1.toLowerCase());
      const nB = mercNodes.find((n) => n.id.toLowerCase() === pipe.node2.toLowerCase());
      if (!nA || !nB) continue;
      const distWorld = Math.hypot((nB.mx - nA.mx) * scaleXY, (nB.my - nA.my) * scaleXY);
      const steps = Math.max(1, Math.min(24, Math.ceil(distWorld / 0.6)));
      let prevPt = toWorld(nA.mx, nA.my, sampleTerrainElev(nA.mx, nA.my));
      for (let s = 1; s <= steps; s++) {
        const u = s / steps;
        const mx = nA.mx + (nB.mx - nA.mx) * u;
        const my = nA.my + (nB.my - nA.my) * u;
        const curPt = toWorld(mx, my, sampleTerrainElev(mx, my));
        pipeSegments.push({ a: prevPt, b: curPt });
        prevPt = curPt;
      }
    }
    if (pipeSegments.length > 0) {
      const cylGeo = new THREE.CylinderGeometry(0.026, 0.026, 1, 6);
      const cylMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.4, metalness: 0.1 });
      const pipeInst = new THREE.InstancedMesh(cylGeo, cylMat, pipeSegments.length);
      const dummy = new THREE.Object3D();
      const up = new THREE.Vector3(0, 1, 0);
      const dir = new THREE.Vector3();
      const mid = new THREE.Vector3();
      for (let i = 0; i < pipeSegments.length; i++) {
        const { a, b } = pipeSegments[i]!;
        dir.subVectors(b, a);
        const len = Math.max(0.01, dir.length());
        mid.addVectors(a, b).multiplyScalar(0.5);
        dummy.position.set(mid.x, mid.y + 0.04, mid.z);
        dummy.quaternion.setFromUnitVectors(up, dir.normalize());
        dummy.scale.set(1, len, 1);
        dummy.updateMatrix();
        pipeInst.setMatrixAt(i, dummy.matrix);
      }
      pipeInst.instanceMatrix.needsUpdate = true;
      scene.add(pipeInst);
    }

    // 4. HGL Pressure Stems
    if (showHgl) {
      const stemPositions: number[] = [];
      for (const n of nodes) {
        const p = nodePosMap.get(n.id.toLowerCase())!;
        const hglHeight = Math.max(0.2, Math.min(8, ((n.pressure ?? 20) / 80) * 4.0));
        stemPositions.push(p.x, p.y + 0.14, p.z, p.x, p.y + 0.14 + hglHeight, p.z);
      }
      const stemGeo = new THREE.BufferGeometry();
      stemGeo.setAttribute("position", new THREE.Float32BufferAttribute(stemPositions, 3));
      scene.add(
        new THREE.LineSegments(
          stemGeo,
          new THREE.LineBasicMaterial({ color: 0xfacc15, transparent: true, opacity: 0.55 }),
        ),
      );
    }

    let rafId = 0;
    const animate = () => {
      if (disposed) return;
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const onResize = () => {
      if (!container || disposed) return;
      const w = Math.max(300, container.clientWidth);
      const h = Math.max(300, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(container);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
    };
  }, [nodes, pipes, colorMode, geoConfig, showHgl, exaggeration]);

  return (
    <div style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}>
      <div ref={mountRef} style={{ width: "100%", height: "100%" }} />
      <div
        style={{
          position: "absolute",
          top: 12,
          insetInlineStart: 12,
          display: "flex",
          gap: 8,
          alignItems: "center",
          padding: "6px 10px",
          borderRadius: 8,
          background: colorMode === "dark" ? "rgba(15,23,42,0.85)" : "rgba(255,255,255,0.92)",
          color: colorMode === "dark" ? "#e2e8f0" : "#0f172a",
          border: "1px solid rgba(148,163,184,0.28)",
          fontSize: 12,
          backdropFilter: "blur(8px)",
        }}
      >
        <select
          value={geoConfig.mode}
          onChange={(e) => setGeoConfig((p) => ({ ...p, mode: e.target.value as GeoMapMode }))}
          aria-label="3D Map Provider"
          style={{
            appearance: "none",
            WebkitAppearance: "none",
            colorScheme: colorMode === "dark" ? "dark" : "light",
            backgroundColor: colorMode === "dark" ? "#1e293b" : "#f8fafc",
            color: colorMode === "dark" ? "#e2e8f0" : "#0f172a",
            border: `1px solid ${colorMode === "dark" ? "rgba(148,163,184,0.32)" : "rgba(15,23,42,0.16)"}`,
            borderRadius: 6,
            padding: "4px 24px 4px 8px",
            fontSize: 12,
            lineHeight: 1.3,
            cursor: "pointer",
            backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='${colorMode === "dark" ? "%2394a3b8" : "%23475569"}' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E")`,
            backgroundRepeat: "no-repeat",
            backgroundPosition: "right 7px center",
          }}
        >
          <option value="public-no-key">{t.publicNoKey}</option>
          <option value="self-hosted">{t.selfHosted}</option>
          <option value="offline-vector">{t.offlineMesh}</option>
        </select>
        {geoConfig.mode !== "offline-vector" && (
          <select
            value={geoConfig.style}
            onChange={(e) => setGeoConfig((p) => ({ ...p, style: e.target.value as GeoMapStyle }))}
            aria-label="3D Map Style"
            style={{
              appearance: "none",
              WebkitAppearance: "none",
              colorScheme: colorMode === "dark" ? "dark" : "light",
              backgroundColor: colorMode === "dark" ? "#1e293b" : "#f8fafc",
              color: colorMode === "dark" ? "#e2e8f0" : "#0f172a",
              border: `1px solid ${colorMode === "dark" ? "rgba(148,163,184,0.32)" : "rgba(15,23,42,0.16)"}`,
              borderRadius: 6,
              padding: "4px 24px 4px 8px",
              fontSize: 12,
              lineHeight: 1.3,
              cursor: "pointer",
              backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='${colorMode === "dark" ? "%2394a3b8" : "%23475569"}' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E")`,
              backgroundRepeat: "no-repeat",
              backgroundPosition: "right 7px center",
            }}
          >
            <option value="satellite">{t.satellite}</option>
            <option value="street-dark">{t.streetDark}</option>
            <option value="street-light">{t.streetLight}</option>
          </select>
        )}
        <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <input type="checkbox" checked={showHgl} onChange={(e) => setShowHgl(e.target.checked)} />
          {t.hglStems}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {t.relief} ×{exaggeration.toFixed(1)}
          <input
            type="range"
            min={1}
            max={6}
            step={0.5}
            value={exaggeration}
            onChange={(e) => setExaggeration(Number(e.target.value))}
            style={{ width: 64 }}
          />
        </label>
      </div>
      <div
        style={{
          position: "absolute",
          bottom: 12,
          left: 12,
          padding: "4px 10px",
          borderRadius: 999,
          background: colorMode === "dark" ? "rgba(15,23,42,0.75)" : "rgba(255,255,255,0.8)",
          fontSize: 11,
          color: colorMode === "dark" ? "#cbd5e1" : "#334155",
          pointerEvents: "none",
        }}
      >
        Left-drag: Orbit/Tilt · Right-drag: Pan · Scroll: Zoom
      </div>
    </div>
  );
};
