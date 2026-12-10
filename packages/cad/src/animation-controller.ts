// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Unified Animation Controller for 3D CAD Co-Simulation.
 *
 * Transport-agnostic kinematics and animation controller that drives real-time 3D CAD
 * components across ModelScript Editor, VS Code Web IDE, and CLI renderers.
 *
 * Supports:
 *  - Post-simulation scrub/replay with binary search and Hermite spline interpolation
 *  - Real-time live co-simulation streaming (MQTT, FMI 2.0/3.0, and Web Worker solvers)
 *  - Full 3×3 direction cosine matrix (Modelica MultiBody R.T) → Three.js Quaternion conversions
 *  - Dynamic unit scaling (meters ⟷ mm, radians ⟷ degrees)
 *  - Soft-tissue volumetric deformation morphing
 *  - Dynamic spatial clearance segment tracking and distance queries
 */

import {
  composeTransformMatrix,
  getUnitScaleFactor,
  quaternionFromDirections,
  quaternionFromEuler,
  quaternionFromMatrix3x3,
  quaternionMultiply,
  quaternionToEuler,
  rotateVectorByQuaternion,
  type Quat,
} from "./kinematics.js";
import type { Mat4 } from "./types.js";

// ── Public Types ─────────────────────────────────────────────────────────────

export type CadDynamicProperty =
  | "position"
  | "rotation"
  | "scale"
  | "deformation"
  | "color"
  | "shapeOffset"
  | "lengthDirection"
  | "widthDirection"
  | "vectorCoordinates"
  | "visible"
  | "attached";

/** Rule governing runtime variable-topology detach/reconnect transitions for a component or sub-chain. */
export interface DynamicAttachmentRule {
  /** Component name whose attachment state can toggle dynamically. */
  readonly componentName: string;
  /** Parent component name when attached (`attached === true`). */
  readonly parentName: string;
  /** Simulation variable driving attachment (`>= threshold` means attached, `< threshold` means detached). */
  readonly attachmentVariable: string;
  /** Threshold separating attached from detached state (default `0.5`). */
  readonly threshold?: number | undefined;
  /** Optional local mounting offset relative to the parent frame when attached. */
  readonly mountOffset?: [number, number, number] | undefined;
  /** Optional local mounting quaternion relative to the parent frame when attached. */
  readonly mountQuaternion?: Quat | undefined;
}

export interface CadDynamicBinding {
  /** Property being animated: position, rotation, scale, deformation, color, visibility, attachment, or MSL frame attributes */
  property: CadDynamicProperty;
  /** Index within property array (0=x, 1=y, 2=z, or 0..8 for 3×3 matrix) */
  index?: number | undefined;
  /** Variable name in DAE simulation result (e.g. "body1.frame_a.r_0[1]") */
  variable: string;
  /** Optional unit of the simulation variable (for auto-scaling) */
  unit?: string | undefined;
  /** Scale factor applied to variable before setting transform */
  scaleFactor?: number | undefined;
}

export interface ComponentDefaultTransform {
  position?: [number, number, number] | undefined;
  rotation?: [number, number, number] | undefined; // in degrees
  quaternion?: Quat | undefined;
  scale?: [number, number, number] | undefined;
  shapeOffset?: [number, number, number] | undefined;
  lengthDirection?: [number, number, number] | undefined;
  widthDirection?: [number, number, number] | undefined;
  vectorCoordinates?: [number, number, number] | undefined;
  headAtOrigin?: boolean | undefined;
  color?: [number, number, number] | undefined;
  visible?: boolean | undefined;
  attached?: boolean | undefined;
}

/** Dynamic deformation configuration for compliant soft-tissue structures or modal elastodynamics. */
export interface DynamicDeformationConfig {
  mode?: "volume_radial" | "anisotropic" | "modal" | undefined;
  referenceVolume?: number | undefined;
  volumeVariable?: string | undefined;
  anchorOrigin?: [number, number, number] | undefined;
  /** Modal deformation parameters */
  modalVariables?: string[] | undefined;
  modeShapes?: Float32Array[] | undefined;
  nodeMap?: Uint32Array | undefined;
}

/** Dynamic spatial clearance segment between two interacting CAD bodies. */
export interface DynamicClearanceSegment {
  partA: string;
  partB: string;
  pointA: [number, number, number];
  pointB: [number, number, number];
  distance: number;
  status: "safe" | "warning" | "danger";
}

export interface AnimationBinding {
  /** Component or body name matching CAD solid name */
  componentName: string;
  /** Dynamic variable bindings */
  bindings: CadDynamicBinding[];
  /** Optional baseline transform and MSL local frame defaults */
  defaults?: ComponentDefaultTransform | undefined;
  /** Optional deformation parameters */
  deformationConfig?: DynamicDeformationConfig | undefined;
  /** Alias for deformationConfig */
  deformation?: DynamicDeformationConfig | undefined;
}

export type AnimationMode = "stopped" | "playing" | "paused" | "live";

export interface ComponentTransform {
  position: [number, number, number];
  rotation: [number, number, number]; // Euler angles in degrees
  quaternion: [number, number, number, number]; // [x, y, z, w]
  scale: [number, number, number];
  color?: [number, number, number] | undefined;
  visible?: boolean | undefined;
  attached?: boolean | undefined;
  matrix: Mat4;
}

export type TransformResult = ComponentTransform;

export interface AnimationState {
  mode: AnimationMode;
  currentTime: number;
  startTime: number;
  stopTime: number;
  playbackSpeed: number;
  hasData: boolean;
}

export type StateListener = (state: AnimationState) => void;

// ── Animation Controller ─────────────────────────────────────────────────────

export class AnimationController {
  // ── Data sources ──
  private timeArray: Float64Array | null = null;
  private variableData = new Map<string, Float64Array>();
  private liveValues = new Map<string, number>();
  private liveTime = 0;

  // ── Playback state ──
  private _mode: AnimationMode = "stopped";
  private _currentTime = 0;
  private _playbackSpeed = 1.0;
  private _startTime = 0;
  private _stopTime = 0;
  private _loop = true;

  // ── Bindings, Defaults & Variable-Topology Attachment Rules ──
  private bindings = new Map<string, CadDynamicBinding[]>();
  private deformationConfigs = new Map<string, DynamicDeformationConfig>();
  private attachmentRules = new Map<string, DynamicAttachmentRule>();
  private defaults = new Map<
    string,
    {
      position: [number, number, number];
      rotation: [number, number, number];
      quaternion: Quat;
      scale: [number, number, number];
      shapeOffset?: [number, number, number] | undefined;
      lengthDirection?: [number, number, number] | undefined;
      widthDirection?: [number, number, number] | undefined;
      vectorCoordinates?: [number, number, number] | undefined;
      headAtOrigin?: boolean | undefined;
      color?: [number, number, number] | undefined;
      visible?: boolean | undefined;
      attached?: boolean | undefined;
    }
  >();

  // ── Dynamic clearance segments ──
  private clearanceSegments: DynamicClearanceSegment[] = [];

  // ── Listeners ──
  private listeners = new Set<StateListener>();

  // ── Getters ──

  get mode(): AnimationMode {
    return this._mode;
  }
  get currentTime(): number {
    return this._mode === "live" ? this.liveTime : this._currentTime;
  }
  get startTime(): number {
    return this._startTime;
  }
  get stopTime(): number {
    return this._stopTime;
  }
  get playbackSpeed(): number {
    return this._playbackSpeed;
  }
  get loop(): boolean {
    return this._loop;
  }
  get hasData(): boolean {
    return this.timeArray !== null && this.timeArray.length > 0;
  }

  get state(): AnimationState {
    return {
      mode: this._mode,
      currentTime: this.currentTime,
      startTime: this._startTime,
      stopTime: this._stopTime,
      playbackSpeed: this._playbackSpeed,
      hasData: this.hasData,
    };
  }

  // ── Lifecycle & Data Loading ───────────────────────────────────────────────

  /**
   * Load completed simulation time-series data for scrubbing and replay.
   *
   * @param t - Array of time points
   * @param y - 2D matrix of variable trajectories: y[timeIndex][varIndex]
   * @param states - Array of variable names matching y columns
   */
  loadTimeseries(t: number[], y: number[][], states: string[]): void {
    if (!t || t.length === 0) return;

    this.timeArray = new Float64Array(t);
    this.variableData.clear();

    const timeCount = t.length;
    for (let vi = 0; vi < states.length; vi++) {
      const data = new Float64Array(timeCount);
      for (let ti = 0; ti < timeCount; ti++) {
        data[ti] = y[ti]?.[vi] ?? 0;
      }
      this.variableData.set(states[vi]!, data);
    }

    this._startTime = t[0]!;
    this._stopTime = t[timeCount - 1]!;
    this._currentTime = this._startTime;

    this.notify();
  }

  /**
   * Set dynamic bindings for components (replaces existing bindings).
   */
  setBindings(bindings: AnimationBinding[]): void {
    this.bindings.clear();
    this.deformationConfigs.clear();

    for (const b of bindings) {
      this.updateBinding(b);
    }
  }

  /**
   * Incrementally add or update dynamic bindings for a single component without resetting others.
   */
  updateBinding(binding: AnimationBinding): void {
    this.bindings.set(binding.componentName, binding.bindings);
    if (binding.defaults) {
      this.setDefault(binding.componentName, binding.defaults);
    }
    const def = binding.deformationConfig || binding.deformation;
    if (def) {
      this.deformationConfigs.set(binding.componentName, def);
    }
  }

  /**
   * Remove dynamic bindings for a single component.
   */
  removeBinding(componentName: string): void {
    this.bindings.delete(componentName);
    this.deformationConfigs.delete(componentName);
    this.attachmentRules.delete(componentName);
  }

  /**
   * Register runtime variable-topology attachment rules (e.g., autonomous arm detach/reconnect).
   */
  setAttachmentRules(rules: readonly DynamicAttachmentRule[]): void {
    this.attachmentRules.clear();
    for (const rule of rules) {
      this.attachmentRules.set(rule.componentName, rule);
    }
  }

  /**
   * Set default baseline transform for a component.
   */
  setDefault(componentName: string, transform: ComponentDefaultTransform): void {
    const pos: [number, number, number] = transform.position ? [...transform.position] : [0, 0, 0];
    const rot: [number, number, number] = transform.rotation ? [...transform.rotation] : [0, 0, 0];
    const quat: Quat = transform.quaternion
      ? [...transform.quaternion]
      : quaternionFromEuler(rot[0], rot[1], rot[2], "XYZ", true);
    const scl: [number, number, number] = transform.scale ? [...transform.scale] : [1, 1, 1];

    this.defaults.set(componentName, {
      position: pos,
      rotation: rot,
      quaternion: quat,
      scale: scl,
      shapeOffset: transform.shapeOffset ? [...transform.shapeOffset] : undefined,
      lengthDirection: transform.lengthDirection ? [...transform.lengthDirection] : undefined,
      widthDirection: transform.widthDirection ? [...transform.widthDirection] : undefined,
      vectorCoordinates: transform.vectorCoordinates ? [...transform.vectorCoordinates] : undefined,
      headAtOrigin: transform.headAtOrigin,
      color: transform.color ? [...transform.color] : undefined,
      visible: transform.visible,
      attached: transform.attached,
    });
  }

  // ── Live Streaming ─────────────────────────────────────────────────────────

  /** Enter live streaming co-simulation mode. */
  goLive(): void {
    this._mode = "live";
    this.notify();
  }

  /** Push a single live variable value. */
  pushLiveValue(variable: string, value: number, time: number): void {
    this.liveValues.set(variable, value);
    this.liveTime = time;
  }

  /** Push a batch of live variable values (from FMI cosim master or WebSocket/MQTT). */
  pushLiveBatch(values: Map<string, number> | Record<string, number>, time: number): void {
    if (values instanceof Map) {
      for (const [k, v] of values) {
        this.liveValues.set(k, v);
      }
    } else {
      for (const k of Object.keys(values)) {
        this.liveValues.set(k, values[k]!);
      }
    }
    this.liveTime = time;
  }

  // ── Playback Controls ──────────────────────────────────────────────────────

  play(): void {
    if (!this.hasData && this._mode !== "live") return;
    this._mode = "playing";
    this.notify();
  }

  pause(): void {
    if (this._mode === "playing") {
      this._mode = "paused";
      this.notify();
    }
  }

  stop(): void {
    this._mode = "stopped";
    this._currentTime = this._startTime;
    this.notify();
  }

  seek(time: number): void {
    this._currentTime = Math.max(this._startTime, Math.min(time, this._stopTime));
    this.notify();
  }

  setSpeed(speed: number): void {
    this._playbackSpeed = Math.max(0.05, Math.min(speed, 50));
    this.notify();
  }

  setLoop(loop: boolean): void {
    this._loop = loop;
    this.notify();
  }

  /**
   * Advance playback clock by `dt` seconds (called from render loop).
   */
  tick(dt: number): void {
    if (this._mode !== "playing") return;

    this._currentTime += dt * this._playbackSpeed;

    if (this._currentTime >= this._stopTime) {
      if (this._loop && this._stopTime > this._startTime) {
        this._currentTime =
          this._startTime + ((this._currentTime - this._startTime) % (this._stopTime - this._startTime));
      } else {
        this._currentTime = this._stopTime;
        this._mode = "paused";
      }
      this.notify();
    }
  }

  // ── Kinematic Evaluation ───────────────────────────────────────────────────

  /**
   * Returns true if the controller has any bindings, defaults, deformation,
   * or attachment rules registered for the given component.
   */
  hasComponentAnimation(componentName: string): boolean {
    const componentBindings = this.bindings.get(componentName);
    return Boolean(
      (componentBindings && componentBindings.length > 0) ||
      this.defaults.has(componentName) ||
      this.deformationConfigs.has(componentName) ||
      this.attachmentRules.has(componentName),
    );
  }

  /**
   * Get the interpolated transform for a component at the current simulation time.
   */
  getTransform(componentName: string, _visited?: Set<string>): ComponentTransform {
    const def = this.defaults.get(componentName) ?? {
      position: [0, 0, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      quaternion: [0, 0, 0, 1] as Quat,
      scale: [1, 1, 1] as [number, number, number],
    };

    const componentBindings = this.bindings.get(componentName);
    const defConfig = this.deformationConfigs.get(componentName);
    const attachRule = this.attachmentRules.get(componentName);
    const hasLocalFrameDefaults = Boolean(
      def.shapeOffset || def.lengthDirection || def.widthDirection || def.vectorCoordinates,
    );

    if ((!componentBindings || componentBindings.length === 0) && !defConfig && !attachRule && !hasLocalFrameDefaults) {
      return {
        position: [...def.position],
        rotation: [...def.rotation],
        quaternion: [...def.quaternion],
        scale: [...def.scale],
        color: def.color ? [...def.color] : undefined,
        visible: def.visible ?? true,
        attached: def.attached ?? true,
        matrix: composeTransformMatrix(def.position, def.quaternion, def.scale),
      };
    }

    const pos: [number, number, number] = [...def.position];
    let quat: Quat = [...def.quaternion];
    const scl: [number, number, number] = [...def.scale];
    const shapeOffset: [number, number, number] = def.shapeOffset ? [...def.shapeOffset] : [0, 0, 0];
    let hasShapeOffset = Boolean(def.shapeOffset);
    const lengthDir: [number, number, number] = def.lengthDirection ? [...def.lengthDirection] : [1, 0, 0];
    const widthDir: [number, number, number] = def.widthDirection ? [...def.widthDirection] : [0, 1, 0];
    let hasLocalDirections = Boolean(def.lengthDirection || def.widthDirection);
    const vecCoords: [number, number, number] = Array.isArray(def.vectorCoordinates)
      ? [...def.vectorCoordinates]
      : [0, 0, 0];
    let hasVectorCoords = Array.isArray(def.vectorCoordinates);
    let color: [number, number, number] | undefined = def.color ? [...def.color] : undefined;
    let visible: boolean = def.visible ?? true;
    let attached: boolean = def.attached ?? true;

    // Check for 3×3 rotation matrix bindings
    const rotMatrixBindings = (componentBindings || []).filter(
      (b) => b.property === "rotation" && b.index !== undefined && b.index >= 0 && b.index < 9,
    );

    const hasFullMatrix = rotMatrixBindings.length >= 9;
    const rMatrix = hasFullMatrix ? new Array<number>(9) : null;
    let matrixValsFound = 0;

    // Check for 3-axis Euler angle bindings
    const eulerAngles: [number, number, number] = [...def.rotation];
    let hasEuler = false;

    // Evaluate dynamic bindings
    if (componentBindings) {
      for (const b of componentBindings) {
        const val = this.getVariableValue(b.variable);
        if (val === null) continue;

        const targetUnit = b.property === "rotation" ? "deg" : "m";
        const scaleFactor = b.scaleFactor ?? (b.unit ? getUnitScaleFactor(b.unit, targetUnit) : 1.0);
        const scaledVal = val * scaleFactor;

        if (b.property === "position") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            pos[idx] = scaledVal;
          }
        } else if (b.property === "rotation") {
          const idx = b.index ?? 0;
          if (rMatrix && idx >= 0 && idx < 9) {
            rMatrix[idx] = val; // direction cosine elements are dimensionless
            matrixValsFound++;
          } else if (idx >= 0 && idx < 3) {
            eulerAngles[idx] = scaledVal;
            hasEuler = true;
          }
        } else if (b.property === "scale") {
          const idx = b.index;
          if (idx !== undefined && idx >= 0 && idx < 3) {
            scl[idx] = scaledVal;
          } else {
            scl[0] = scaledVal;
            scl[1] = scaledVal;
            scl[2] = scaledVal;
          }
        } else if (b.property === "shapeOffset") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            shapeOffset[idx] = scaledVal;
            hasShapeOffset = true;
          }
        } else if (b.property === "lengthDirection") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            lengthDir[idx] = val;
            hasLocalDirections = true;
          }
        } else if (b.property === "widthDirection") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            widthDir[idx] = val;
            hasLocalDirections = true;
          }
        } else if (b.property === "vectorCoordinates") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            vecCoords[idx] = scaledVal;
            hasVectorCoords = true;
          }
        } else if (b.property === "color") {
          const idx = b.index ?? 0;
          if (idx >= 0 && idx < 3) {
            if (!color) color = [0.7, 0.7, 0.7];
            color[idx] = val > 1.0 ? Math.min(1, Math.max(0, val / 255)) : Math.min(1, Math.max(0, val));
          }
        } else if (b.property === "visible") {
          visible = val >= 0.5;
        } else if (b.property === "attached") {
          attached = val >= 0.5;
        }
      }
    }

    // Resolve reference frame orientation (R.T or Euler)
    if (rMatrix && matrixValsFound >= 9) {
      quat = quaternionFromMatrix3x3(rMatrix, true);
    } else if (hasEuler) {
      quat = quaternionFromEuler(eulerAngles[0], eulerAngles[1], eulerAngles[2], "XYZ", true);
    }

    // Resolve variable-topology parent coupling when an attachment rule is active
    if (attachRule) {
      const attVal = this.getVariableValue(attachRule.attachmentVariable);
      const threshold = attachRule.threshold ?? 0.5;
      if (attVal !== null) {
        attached = attVal >= threshold;
      }
      if (attached && (!_visited || !_visited.has(attachRule.parentName))) {
        const visited = _visited ? new Set(_visited) : new Set<string>();
        visited.add(componentName);
        const parentTf = this.getTransform(attachRule.parentName, visited);
        const mountOffset = attachRule.mountOffset ?? [0, 0, 0];
        const localPos: [number, number, number] = [
          pos[0] + mountOffset[0],
          pos[1] + mountOffset[1],
          pos[2] + mountOffset[2],
        ];
        const rotatedOffset = rotateVectorByQuaternion(localPos, parentTf.quaternion);
        pos[0] = parentTf.position[0] + rotatedOffset[0];
        pos[1] = parentTf.position[1] + rotatedOffset[1];
        pos[2] = parentTf.position[2] + rotatedOffset[2];
        const mountQuat = attachRule.mountQuaternion ?? [0, 0, 0, 1];
        quat = quaternionMultiply(parentTf.quaternion, quaternionMultiply(mountQuat, quat));
      }
    }

    // Resolve MSL PartialVector (coordinates[1..3] -> length and lengthDirection)
    if (hasVectorCoords) {
      const vx = vecCoords[0];
      const vy = vecCoords[1];
      const vz = vecCoords[2];
      const vLen = Math.hypot(vx, vy, vz);
      scl[0] = vLen;
      if (vLen > 1e-9) {
        lengthDir[0] = vx / vLen;
        lengthDir[1] = vy / vLen;
        lengthDir[2] = vz / vLen;
        hasLocalDirections = true;
      }
      if (def.headAtOrigin) {
        shapeOffset[0] -= vx;
        shapeOffset[1] -= vy;
        shapeOffset[2] -= vz;
        hasShapeOffset = true;
      }
    }

    // Apply MSL local shape offset: r_world = r + Frames.resolve1(R, r_shape)
    if (hasShapeOffset && (shapeOffset[0] !== 0 || shapeOffset[1] !== 0 || shapeOffset[2] !== 0)) {
      const worldOffset = rotateVectorByQuaternion(shapeOffset, quat);
      pos[0] += worldOffset[0];
      pos[1] += worldOffset[1];
      pos[2] += worldOffset[2];
    }

    // Apply MSL local shape basis orientation (lengthDirection & widthDirection)
    if (hasLocalDirections) {
      const qShape = quaternionFromDirections(lengthDir, widthDir);
      quat = quaternionMultiply(quat, qShape);
    }

    // Handle volumetric deformation
    if (defConfig && defConfig.volumeVariable) {
      const vVal = this.getVariableValue(defConfig.volumeVariable);
      if (vVal !== null && vVal > 0) {
        const v0 = defConfig.referenceVolume || 1.0;
        const radialScale = Math.cbrt(vVal / v0);
        scl[0] *= radialScale;
        scl[1] *= radialScale;
        scl[2] *= radialScale;
      }
    }

    const rotDeg = quaternionToEuler(quat, "XYZ", true);

    return {
      position: pos,
      rotation: rotDeg,
      quaternion: quat,
      scale: scl,
      color,
      visible,
      attached,
      matrix: composeTransformMatrix(pos, quat, scl),
    };
  }

  /**
   * Computes the real-time displacement offsets (dx, dy, dz) for mesh vertices
   * of a component configured with modal elastodynamics:
   *   u_j(t) = sum_i(Phi_{j,i} * q_i(t))
   */
  public getModalDisplacements(componentName: string, numVertices?: number): Float32Array | null {
    const defConfig = this.deformationConfigs.get(componentName);
    if (!defConfig || defConfig.mode !== "modal" || !defConfig.modalVariables || !defConfig.modeShapes) {
      return null;
    }

    const { modalVariables, modeShapes, nodeMap } = defConfig;
    const numModes = Math.min(modalVariables.length, modeShapes.length);
    if (numModes === 0) return null;

    const firstShape = modeShapes[0]!;
    const nodeCount = Math.floor(firstShape.length / 3);
    const vertCount = numVertices ?? (nodeMap ? nodeMap.length : nodeCount);
    if (vertCount === 0) return null;

    const displacements = new Float32Array(vertCount * 3);

    for (let m = 0; m < numModes; m++) {
      const qName = modalVariables[m]!;
      const qVal = this.getVariableValue(qName);
      if (qVal === null || qVal === 0) continue;

      const shape = modeShapes[m]!;

      for (let v = 0; v < vertCount; v++) {
        const nodeIdx = nodeMap ? nodeMap[v]! : v;
        if (nodeIdx < nodeCount) {
          const sIdx = nodeIdx * 3;
          const vIdx = v * 3;
          displacements[vIdx] = (displacements[vIdx] ?? 0) + (shape[sIdx] ?? 0) * qVal;
          displacements[vIdx + 1] = (displacements[vIdx + 1] ?? 0) + (shape[sIdx + 1] ?? 0) * qVal;
          displacements[vIdx + 2] = (displacements[vIdx + 2] ?? 0) + (shape[sIdx + 2] ?? 0) * qVal;
        }
      }
    }

    return displacements;
  }

  // ── Dynamic Clearance Methods ──────────────────────────────────────────────

  /** Register dynamic clearance segments between moving / deforming bodies. */
  setClearanceSegments(segments: DynamicClearanceSegment[]): void {
    this.clearanceSegments = segments;
  }

  /** Retrieve current clearance segments. */
  getClearanceSegments(): DynamicClearanceSegment[] {
    return this.clearanceSegments;
  }

  /** Compute spatial clearance distance between two components. */
  computeClearanceDistance(partA: string, partB: string): number | null {
    const seg = this.clearanceSegments.find(
      (s) => (s.partA === partA && s.partB === partB) || (s.partA === partB && s.partB === partA),
    );
    if (seg) return seg.distance;

    const tfA = this.getTransform(partA);
    const tfB = this.getTransform(partB);
    const dx = tfA.position[0] - tfB.position[0];
    const dy = tfA.position[1] - tfB.position[1];
    const dz = tfA.position[2] - tfB.position[2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /**
   * Get value of a simulation variable at current playback time.
   */
  getVariableValue(variable: string): number | null {
    if (this._mode === "live") {
      return this.liveValues.get(variable) ?? null;
    }
    return this.interpolate(variable, this._currentTime);
  }

  /**
   * Inspect all bound variables and their current values for a component.
   */
  getComponentValues(
    componentName: string,
  ): { variable: string; property: string; index: number; value: number | null }[] {
    const compBindings = this.bindings.get(componentName);
    if (!compBindings) return [];

    return compBindings.map((b) => ({
      variable: b.variable,
      property: b.property,
      index: b.index ?? 0,
      value: this.getVariableValue(b.variable),
    }));
  }

  /** Subscribe to animation state changes. Returns unsubscribe function. */
  onStateChange(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── Private Interpolation ──────────────────────────────────────────────────

  private interpolate(variable: string, time: number): number | null {
    const varData = this.variableData.get(variable);
    if (!varData || !this.timeArray || this.timeArray.length === 0) return null;

    const t = this.timeArray;
    const n = t.length;

    if (time <= t[0]!) return varData[0]!;
    if (time >= t[n - 1]!) return varData[n - 1]!;

    let lo = 0;
    let hi = n - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >>> 1;
      if (t[mid]! <= time) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const dt = t[hi]! - t[lo]!;
    if (dt === 0) return varData[lo]!;
    const alpha = (time - t[lo]!) / dt;
    return varData[lo]! + alpha * (varData[hi]! - varData[lo]!);
  }

  private notify(): void {
    const snapshot = this.state;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
