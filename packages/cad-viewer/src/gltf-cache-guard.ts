// SPDX-License-Identifier: AGPL-3.0-or-later

import { useGLTF } from "@react-three/drei";
import { useEffect } from "react";
import type * as THREE from "three";

interface RetainedGltfEntry {
  refs: number;
  lastUsed: number;
}

const MAX_RETAINED_DYNAMIC_GLTF_URLS = 6;
const retainedUrls = new Map<string, RetainedGltfEntry>();
const registeredScenes = new Map<string, THREE.Object3D>();
let clockSeq = 0;
let evictionScheduled = false;

const TEXTURE_MAP_KEYS = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "aoMap",
  "emissiveMap",
  "bumpMap",
  "alphaMap",
  "envMap",
  "lightMap",
  "specularMap",
  "displacementMap",
] as const;

function isDynamicGltfUrl(url: string): boolean {
  return url.startsWith("data:") || url.startsWith("blob:");
}

function disposeGltfSceneResources(scene: THREE.Object3D): void {
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();

  scene.traverse((child) => {
    const maybeMesh = child as {
      geometry?: THREE.BufferGeometry | undefined;
      material?: THREE.Material | THREE.Material[] | undefined;
    };
    if (
      maybeMesh.geometry &&
      typeof maybeMesh.geometry.dispose === "function" &&
      !disposedGeometries.has(maybeMesh.geometry)
    ) {
      disposedGeometries.add(maybeMesh.geometry);
      try {
        maybeMesh.geometry.dispose();
      } catch {
        // Ignore geometry disposal errors
      }
    }
    const mats = Array.isArray(maybeMesh.material)
      ? maybeMesh.material
      : maybeMesh.material
        ? [maybeMesh.material]
        : [];
    for (const mat of mats) {
      if (!mat || disposedMaterials.has(mat)) continue;
      disposedMaterials.add(mat);
      const matRecord = mat as unknown as Record<string, unknown>;
      for (const key of TEXTURE_MAP_KEYS) {
        const tex = matRecord[key] as THREE.Texture | null | undefined;
        if (tex && typeof tex.dispose === "function" && !disposedTextures.has(tex)) {
          disposedTextures.add(tex);
          try {
            tex.dispose();
          } catch {
            // Ignore texture disposal errors
          }
        }
      }
      if (typeof mat.dispose === "function") {
        try {
          mat.dispose();
        } catch {
          // Ignore material disposal errors
        }
      }
    }
  });
}

function scheduleLruEviction(): void {
  if (evictionScheduled || retainedUrls.size <= MAX_RETAINED_DYNAMIC_GLTF_URLS) {
    return;
  }
  evictionScheduled = true;
  queueMicrotask(() => {
    evictionScheduled = false;
    while (retainedUrls.size > MAX_RETAINED_DYNAMIC_GLTF_URLS) {
      let oldestUrl: string | null = null;
      let oldestStamp = Infinity;
      for (const [candidateUrl, entry] of retainedUrls.entries()) {
        if (entry.refs <= 0 && entry.lastUsed < oldestStamp) {
          oldestStamp = entry.lastUsed;
          oldestUrl = candidateUrl;
        }
      }
      if (!oldestUrl) {
        break;
      }
      retainedUrls.delete(oldestUrl);
      const sceneToDispose = registeredScenes.get(oldestUrl);
      registeredScenes.delete(oldestUrl);
      if (sceneToDispose) {
        disposeGltfSceneResources(sceneToDispose);
      }
      try {
        useGLTF.clear(oldestUrl);
      } catch {
        // Ignore clear errors for already-evicted entries
      }
      if (oldestUrl.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        try {
          URL.revokeObjectURL(oldestUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
  });
}

/**
 * Registers a loaded `THREE.Object3D` scene for a dynamic (`data:` / `blob:`) GLTF URL
 * so its BufferGeometries, Materials, and texture maps are disposed upon LRU eviction.
 */
export function registerGltfSceneForDisposal(url: string, scene: THREE.Object3D | null | undefined): void {
  if (!url || !scene || !isDynamicGltfUrl(url)) return;
  registeredScenes.set(url, scene);
}

/**
 * Retains a `data:` or `blob:` GLTF/GLB URL in `@react-three/drei`'s shared `useGLTF`
 * cache across React StrictMode mount/cleanup cycles, pointer-hover re-renders, and
 * 2D ↔ 3D ↔ VR Rotunda switches, while still bounding cache size via deferred LRU eviction.
 *
 * IMPORTANT: Never call `useGLTF.clear(url)` or dispose the shared `scene` geometries
 * synchronously inside a component cleanup — `scene.clone(true)` shares BufferGeometry
 * and Material references with the cached scene, and synchronous eviction triggers an
 * infinite Suspense flicker loop on every re-render.
 */
export function useRetainGltfUrl(url: string, scene?: THREE.Object3D | null): void {
  useEffect(() => {
    if (!isDynamicGltfUrl(url)) return;
    if (scene) {
      registeredScenes.set(url, scene);
    }
    const existing = retainedUrls.get(url);
    if (existing) {
      existing.refs += 1;
      existing.lastUsed = ++clockSeq;
    } else {
      retainedUrls.set(url, { refs: 1, lastUsed: ++clockSeq });
    }
    return () => {
      const entry = retainedUrls.get(url);
      if (entry) {
        entry.refs = Math.max(0, entry.refs - 1);
        entry.lastUsed = ++clockSeq;
      }
      scheduleLruEviction();
    };
  }, [url, scene]);
}
