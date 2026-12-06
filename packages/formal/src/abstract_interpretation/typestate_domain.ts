// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Finite-State Typestate & Resource Protocol Domain.
 *
 * Implements a Cousot-style powerset typestate lattice for static verification
 * of resource lifecycles and protocol state machines:
 *   - `FILE_PROTOCOL` (MISRA C 22.1–22.10): file stream open/read/write/close,
 *     detecting leaked `FILE *`, `fclose(NULL)`, double `fclose`, and mode violations.
 *   - `MUTEX_PROTOCOL`: lock/unlock lifecycle, detecting double-lock,
 *     unlock-without-lock, exit-while-locked, and lock-order inversion cycles.
 *   - `HEAP_LEAK_PROTOCOL` (MISRA C 21.3 / 22.1): heap allocation lifecycle
 *     with escape reachability from `return`, globals, and out-parameters.
 */

import type { AbstractDomain } from "@modelscript/runtime";

export interface TypestateTransition {
  readonly from: ReadonlySet<string>;
  readonly op: string;
  readonly to: string | readonly string[];
}

export interface TypestateDiagnosticSpec {
  readonly rule: string;
  readonly message: (resourceId: string, state: string, op: string) => string;
}

export interface TypestateProtocol {
  readonly name: string;
  readonly states: readonly string[];
  readonly initialState: string;
  readonly terminalStates: ReadonlySet<string>;
  readonly transitions: ReadonlyMap<string, readonly TypestateTransition[]>;
  readonly leakRule: string;
  readonly leakMessage: (resourceId: string, activeStates: readonly string[]) => string;
  readonly invalidOpDiagnostic?: (resourceId: string, fromState: string, op: string) => TypestateDiagnosticSpec;
}

export interface TypestateViolation {
  readonly protocol: string;
  readonly resourceId: string;
  readonly op: string;
  readonly currentStates: readonly string[];
  readonly kind: "definite" | "possible";
  readonly rule: string;
  readonly message: string;
}

export interface TypestateResourceEntry {
  readonly protocolName: string;
  readonly states: ReadonlySet<string>;
}

export interface TypestateTransitionResult {
  readonly state: TypestateState;
  readonly violations: readonly TypestateViolation[];
}

export interface LockOrderCycle {
  readonly cycle: readonly string[];
  readonly message: string;
}

function setIsSubset(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  for (const item of sub) {
    if (!sup.has(item)) return false;
  }
  return true;
}

function setUnion(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>(a);
  for (const item of b) {
    out.add(item);
  }
  return out;
}

function setIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const item of a) {
    if (b.has(item)) out.add(item);
  }
  return out;
}

function cloneEdgeMap(src: ReadonlyMap<string, ReadonlySet<string>>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [k, targets] of src) {
    if (targets.size > 0) {
      out.set(k, new Set<string>(targets));
    }
  }
  return out;
}

function unionEdgeMaps(
  a: ReadonlyMap<string, ReadonlySet<string>>,
  b: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = cloneEdgeMap(a);
  for (const [k, targets] of b) {
    const existing = out.get(k);
    if (existing) {
      for (const t of targets) existing.add(t);
    } else if (targets.size > 0) {
      out.set(k, new Set<string>(targets));
    }
  }
  return out;
}

function intersectEdgeMaps(
  a: ReadonlyMap<string, ReadonlySet<string>>,
  b: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [k, aTargets] of a) {
    const bTargets = b.get(k);
    if (!bTargets) continue;
    const inter = setIntersection(aTargets, bTargets);
    if (inter.size > 0) {
      out.set(k, inter);
    }
  }
  return out;
}

function edgeMapIsSubset(
  sub: ReadonlyMap<string, ReadonlySet<string>>,
  sup: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const [k, subTargets] of sub) {
    if (subTargets.size === 0) continue;
    const supTargets = sup.get(k);
    if (!supTargets || !setIsSubset(subTargets, supTargets)) {
      return false;
    }
  }
  return true;
}

function buildTransitionMap(
  transitions: readonly TypestateTransition[],
): ReadonlyMap<string, readonly TypestateTransition[]> {
  const map = new Map<string, TypestateTransition[]>();
  for (const t of transitions) {
    const list = map.get(t.op);
    if (list) {
      list.push(t);
    } else {
      map.set(t.op, [t]);
    }
  }
  return map;
}

// =============================================================================
// Built-in Protocols
// =============================================================================

/**
 * MISRA C:2012 Rules 22.1–22.10 FILE * stream protocol.
 * Lifecycle: closed -> open_read | open_write | open_rw -> closed (or null on failed fopen).
 */
export const FILE_PROTOCOL: TypestateProtocol = {
  name: "FILE_PROTOCOL",
  states: ["closed", "open_read", "open_write", "open_rw", "null"],
  initialState: "closed",
  terminalStates: new Set(["closed", "null"]),
  transitions: buildTransitionMap([
    { from: new Set(["closed", "null"]), op: "fopen_r", to: "open_read" },
    { from: new Set(["closed", "null"]), op: "fopen_w", to: "open_write" },
    { from: new Set(["closed", "null"]), op: "fopen_rw", to: "open_rw" },
    { from: new Set(["closed", "null"]), op: "fopen_r_may_fail", to: ["open_read", "null"] },
    { from: new Set(["closed", "null"]), op: "fopen_w_may_fail", to: ["open_write", "null"] },
    { from: new Set(["closed", "null"]), op: "fopen_rw_may_fail", to: ["open_rw", "null"] },
    { from: new Set(["open_read"]), op: "fread", to: "open_read" },
    { from: new Set(["open_rw"]), op: "fread", to: "open_rw" },
    { from: new Set(["open_read"]), op: "fgetc", to: "open_read" },
    { from: new Set(["open_rw"]), op: "fgetc", to: "open_rw" },
    { from: new Set(["open_read"]), op: "fgets", to: "open_read" },
    { from: new Set(["open_rw"]), op: "fgets", to: "open_rw" },
    { from: new Set(["open_read"]), op: "read", to: "open_read" },
    { from: new Set(["open_rw"]), op: "read", to: "open_rw" },
    { from: new Set(["open_write"]), op: "fwrite", to: "open_write" },
    { from: new Set(["open_rw"]), op: "fwrite", to: "open_rw" },
    { from: new Set(["open_write"]), op: "fputc", to: "open_write" },
    { from: new Set(["open_rw"]), op: "fputc", to: "open_rw" },
    { from: new Set(["open_write"]), op: "fputs", to: "open_write" },
    { from: new Set(["open_rw"]), op: "fputs", to: "open_rw" },
    { from: new Set(["open_write"]), op: "write", to: "open_write" },
    { from: new Set(["open_rw"]), op: "write", to: "open_rw" },
    { from: new Set(["open_read", "open_write", "open_rw"]), op: "fclose", to: "closed" },
    { from: new Set(["open_read", "open_write", "open_rw"]), op: "close", to: "closed" },
  ]),
  leakRule: "MISRA-C-22.1",
  leakMessage: (resourceId, activeStates) =>
    `Leaked FILE * handle '${resourceId}' on scope exit (active states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "fclose" || op === "close") {
      if (fromState === "null") {
        return {
          rule: "MISRA-C-22.1",
          message: (id) => `Calling fclose(NULL) on '${id}' invokes undefined behavior`,
        };
      }
      if (fromState === "closed") {
        return {
          rule: "MISRA-C-22.2",
          message: (id) => `Double fclose on already-closed stream '${id}'`,
        };
      }
    }
    if (op === "fread" || op === "fgetc" || op === "fgets" || op === "read") {
      if (fromState === "open_write") {
        return {
          rule: "MISRA-C-22.5",
          message: (id) => `Read operation '${op}' on write-only stream '${id}'`,
        };
      }
      if (fromState === "closed") {
        return {
          rule: "MISRA-C-22.5",
          message: (id) => `Read operation '${op}' on closed stream '${id}'`,
        };
      }
      if (fromState === "null") {
        return {
          rule: "MISRA-C-22.1",
          message: (id) => `Read operation '${op}' on NULL stream '${id}'`,
        };
      }
    }
    if (op === "fwrite" || op === "fputc" || op === "fputs" || op === "write") {
      if (fromState === "open_read") {
        return {
          rule: "MISRA-C-22.5",
          message: (id) => `Write operation '${op}' on read-only stream '${id}'`,
        };
      }
      if (fromState === "closed") {
        return {
          rule: "MISRA-C-22.5",
          message: (id) => `Write operation '${op}' on closed stream '${id}'`,
        };
      }
      if (fromState === "null") {
        return {
          rule: "MISRA-C-22.1",
          message: (id) => `Write operation '${op}' on NULL stream '${id}'`,
        };
      }
    }
    if (op.startsWith("fopen")) {
      return {
        rule: "MISRA-C-22.1",
        message: (id, st) => `Opening '${id}' with '${op}' while already in state '${st}' leaks the previous FILE *`,
      };
    }
    return {
      rule: "MISRA-C-22.1",
      message: (id, st) => `Invalid FILE * operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

/**
 * Mutual exclusion lock protocol: unlocked -> locked -> unlocked.
 * Tracks double-lock, unlock-without-lock, exit-while-locked, and lock-order inversions.
 */
export const MUTEX_PROTOCOL: TypestateProtocol = {
  name: "MUTEX_PROTOCOL",
  states: ["unlocked", "locked"],
  initialState: "unlocked",
  terminalStates: new Set(["unlocked"]),
  transitions: buildTransitionMap([
    { from: new Set(["unlocked"]), op: "lock", to: "locked" },
    { from: new Set(["locked"]), op: "unlock", to: "unlocked" },
  ]),
  leakRule: "CON31-C",
  leakMessage: (resourceId, activeStates) =>
    `Scope/function exit while mutex '${resourceId}' may remain locked (states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "lock" && fromState === "locked") {
      return {
        rule: "CON31-C",
        message: (id) => `Double-lock on mutex '${id}' (already locked)`,
      };
    }
    if (op === "unlock" && fromState === "unlocked") {
      return {
        rule: "CON31-C",
        message: (id) => `Unlock on mutex '${id}' without holding lock`,
      };
    }
    return {
      rule: "CON31-C",
      message: (id, st) => `Invalid mutex operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

/**
 * MISRA C:2012 Rules 21.3 / 22.1 Heap allocation lifecycle & escape-reachability protocol.
 * Detects `alive` allocations unreachable from `return`, globals, or out-parameters at scope exit.
 */
export const HEAP_LEAK_PROTOCOL: TypestateProtocol = {
  name: "HEAP_LEAK_PROTOCOL",
  states: ["unallocated", "alive", "freed", "escaped", "null"],
  initialState: "unallocated",
  terminalStates: new Set(["unallocated", "freed", "escaped", "null"]),
  transitions: buildTransitionMap([
    { from: new Set(["unallocated", "freed", "null"]), op: "malloc", to: "alive" },
    { from: new Set(["unallocated", "freed", "null"]), op: "calloc", to: "alive" },
    { from: new Set(["unallocated", "freed", "null"]), op: "alloc", to: "alive" },
    { from: new Set(["unallocated", "freed", "null"]), op: "malloc_may_fail", to: ["alive", "null"] },
    { from: new Set(["alive", "escaped"]), op: "free", to: "freed" },
    { from: new Set(["null"]), op: "free", to: "null" },
    { from: new Set(["alive"]), op: "escape", to: "escaped" },
    { from: new Set(["escaped"]), op: "escape", to: "escaped" },
    { from: new Set(["null"]), op: "escape", to: "null" },
    { from: new Set(["alive"]), op: "return", to: "escaped" },
    { from: new Set(["escaped"]), op: "return", to: "escaped" },
    { from: new Set(["null"]), op: "return", to: "null" },
    { from: new Set(["alive"]), op: "store_global", to: "escaped" },
    { from: new Set(["alive"]), op: "store_out", to: "escaped" },
    { from: new Set(["alive"]), op: "deref", to: "alive" },
    { from: new Set(["escaped"]), op: "deref", to: "escaped" },
    { from: new Set(["alive"]), op: "use", to: "alive" },
    { from: new Set(["escaped"]), op: "use", to: "escaped" },
  ]),
  leakRule: "MISRA-C-21.3/22.1",
  leakMessage: (resourceId, activeStates) =>
    `Heap allocation '${resourceId}' is alive and unreachable from return, globals, or out-parameters at scope exit (states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "free") {
      if (fromState === "freed") {
        return {
          rule: "MISRA-C-22.2",
          message: (id) => `Double free of heap allocation '${id}'`,
        };
      }
      if (fromState === "unallocated") {
        return {
          rule: "MISRA-C-22.2",
          message: (id) => `Free of unallocated pointer '${id}'`,
        };
      }
    }
    if ((op === "malloc" || op === "calloc" || op === "alloc" || op === "malloc_may_fail") && fromState === "alive") {
      return {
        rule: "MISRA-C-21.3/22.1",
        message: (id) => `Re-allocating '${id}' while previous allocation is still alive leaks memory`,
      };
    }
    if ((op === "deref" || op === "use") && fromState === "freed") {
      return {
        rule: "CWE-416",
        message: (id) => `Use-after-free on '${id}'`,
      };
    }
    if ((op === "deref" || op === "use") && fromState === "null") {
      return {
        rule: "CWE-476",
        message: (id) => `Null pointer dereference on '${id}'`,
      };
    }
    if (fromState === "freed" && (op === "escape" || op === "return" || op === "store_global" || op === "store_out")) {
      return {
        rule: "CWE-416",
        message: (id) => `Returning or escaping freed heap pointer '${id}'`,
      };
    }
    return {
      rule: "MISRA-C-21.3/22.1",
      message: (id, st) => `Invalid heap operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

export const OPTIONAL_ARG_PROTOCOL: TypestateProtocol = {
  name: "OPTIONAL_ARG_PROTOCOL",
  states: ["Unchecked", "Present", "Absent"],
  initialState: "Unchecked",
  terminalStates: new Set(["Unchecked", "Present", "Absent"]),
  transitions: buildTransitionMap([
    { from: new Set(["Unchecked", "Present"]), op: "present_true", to: "Present" },
    { from: new Set(["Unchecked", "Absent"]), op: "present_false", to: "Absent" },
    { from: new Set(["Present"]), op: "use", to: "Present" },
  ]),
  leakRule: "F-OPTIONAL",
  leakMessage: (resourceId, activeStates) =>
    `Optional argument '${resourceId}' remained in states: ${activeStates.join(", ")}`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "use" && fromState === "Absent") {
      return {
        rule: "OPTIONAL_ABSENT_USE",
        message: (id) => `Optional dummy argument '${id}' accessed on branch where PRESENT(${id}) is false`,
      };
    }
    if (op === "use" && fromState === "Unchecked") {
      return {
        rule: "OPTIONAL_UNCHECKED_USE",
        message: (id) => `Optional dummy argument '${id}' accessed without a dominating PRESENT(${id}) guard`,
      };
    }
    return {
      rule: "F-OPTIONAL",
      message: (id, st) => `Invalid optional-argument operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

export const ALLOCATABLE_PROTOCOL: TypestateProtocol = {
  name: "ALLOCATABLE_PROTOCOL",
  states: ["Unallocated", "Allocated", "Deallocated"],
  initialState: "Unallocated",
  terminalStates: new Set(["Unallocated", "Allocated", "Deallocated"]),
  transitions: buildTransitionMap([
    { from: new Set(["Unallocated", "Deallocated"]), op: "allocate", to: "Allocated" },
    { from: new Set(["Unallocated", "Allocated", "Deallocated"]), op: "allocated_true", to: "Allocated" },
    { from: new Set(["Unallocated", "Allocated", "Deallocated"]), op: "allocated_false", to: "Unallocated" },
    { from: new Set(["Allocated"]), op: "access", to: "Allocated" },
    { from: new Set(["Allocated"]), op: "deallocate", to: "Deallocated" },
    { from: new Set(["Allocated"]), op: "move_alloc_out", to: "Unallocated" },
    { from: new Set(["Unallocated", "Deallocated"]), op: "move_alloc_in", to: "Allocated" },
  ]),
  leakRule: "F-ALLOCATABLE",
  leakMessage: (resourceId, activeStates) =>
    `Allocatable '${resourceId}' remained in states: ${activeStates.join(", ")}`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "access" && (fromState === "Unallocated" || fromState === "Deallocated")) {
      return {
        rule: "ALLOCATABLE_UNALLOCATED_ACCESS",
        message: (id, st) => `Access to allocatable '${id}' while in '${st}' state`,
      };
    }
    if (op === "deallocate" && (fromState === "Unallocated" || fromState === "Deallocated")) {
      return {
        rule: "ALLOCATABLE_DOUBLE_DEALLOCATE",
        message: (id, st) => `Deallocate on allocatable '${id}' while already in '${st}' state`,
      };
    }
    if (op === "allocate" && fromState === "Allocated") {
      return {
        rule: "ALLOCATABLE_ALREADY_ALLOCATED",
        message: (id) => `Allocate called on '${id}' while already allocated`,
      };
    }
    return {
      rule: "F-ALLOCATABLE",
      message: (id, st) => `Invalid allocatable operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

export const IRQ_PROTOCOL: TypestateProtocol = {
  name: "IRQ_PROTOCOL",
  states: ["Enabled", "Disabled"],
  initialState: "Enabled",
  terminalStates: new Set(["Enabled"]),
  transitions: buildTransitionMap([
    { from: new Set(["Enabled"]), op: "disable_irq", to: "Disabled" },
    { from: new Set(["Disabled"]), op: "enable_irq", to: "Enabled" },
  ]),
  leakRule: "IRQ_LEFT_DISABLED",
  leakMessage: (resourceId, activeStates) =>
    `Scope/function exit while interrupt state '${resourceId}' may remain disabled (states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "disable_irq" && fromState === "Disabled") {
      return {
        rule: "IRQ_DOUBLE_DISABLE",
        message: (id) => `Interrupts '${id}' disabled twice without intermediate enable`,
      };
    }
    if (op === "enable_irq" && fromState === "Enabled") {
      return {
        rule: "IRQ_UNBALANCED_ENABLE",
        message: (id) => `Interrupts '${id}' enabled without a matching disable`,
      };
    }
    return {
      rule: "IRQ_PROTOCOL",
      message: (id, st) => `Invalid IRQ operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

export const DMA_PROTOCOL: TypestateProtocol = {
  name: "DMA_PROTOCOL",
  states: ["Idle", "Active"],
  initialState: "Idle",
  terminalStates: new Set(["Idle"]),
  transitions: buildTransitionMap([
    { from: new Set(["Idle"]), op: "dma_start", to: "Active" },
    { from: new Set(["Active"]), op: "dma_wait", to: "Idle" },
    { from: new Set(["Active"]), op: "dma_complete", to: "Idle" },
    { from: new Set(["Idle"]), op: "cpu_write", to: "Idle" },
  ]),
  leakRule: "DMA_ACTIVE_ON_EXIT",
  leakMessage: (resourceId, activeStates) =>
    `Scope/function exit while DMA transfer on '${resourceId}' may still be active (states: ${activeStates.join(", ")})`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "cpu_write" && fromState === "Active") {
      return {
        rule: "DMA_CPU_WRITE_RACE",
        message: (id) => `CPU write to DMA buffer '${id}' while DMA transfer is still active`,
      };
    }
    if (op === "dma_start" && fromState === "Active") {
      return {
        rule: "DMA_DOUBLE_START",
        message: (id) => `DMA transfer started on '${id}' while a previous transfer is active`,
      };
    }
    return {
      rule: "DMA_PROTOCOL",
      message: (id, st) => `Invalid DMA operation '${op}' on '${id}' in state '${st}'`,
    };
  },
};

export const BUILTIN_TYPESTATE_PROTOCOLS: readonly TypestateProtocol[] = [
  FILE_PROTOCOL,
  MUTEX_PROTOCOL,
  HEAP_LEAK_PROTOCOL,
  OPTIONAL_ARG_PROTOCOL,
  ALLOCATABLE_PROTOCOL,
  IRQ_PROTOCOL,
  DMA_PROTOCOL,
];

// =============================================================================
// TypestateState
// =============================================================================

export class TypestateState {
  public readonly isBottomState: boolean;
  public readonly isTopState: boolean;
  public readonly resources: ReadonlyMap<string, TypestateResourceEntry>;
  /** May-occur lock ordering edges `A -> B` (A held while acquiring B). */
  public readonly lockOrderEdges: ReadonlyMap<string, ReadonlySet<string>>;
  /** Must-escape roots (`return`, `global:...`, `out:...`). */
  public readonly escapeRoots: ReadonlySet<string>;
  /** Must-reachability pointer edges from roots/pointers/allocs to heap allocations. */
  public readonly mustPointsTo: ReadonlyMap<string, ReadonlySet<string>>;

  constructor(options?: {
    isBottomState?: boolean;
    isTopState?: boolean;
    resources?: ReadonlyMap<string, TypestateResourceEntry>;
    lockOrderEdges?: ReadonlyMap<string, ReadonlySet<string>>;
    escapeRoots?: ReadonlySet<string>;
    mustPointsTo?: ReadonlyMap<string, ReadonlySet<string>>;
  }) {
    this.isBottomState = options?.isBottomState ?? false;
    this.isTopState = options?.isTopState ?? false;

    const clonedRes = new Map<string, TypestateResourceEntry>();
    if (!this.isBottomState && !this.isTopState && options?.resources) {
      for (const [id, entry] of options.resources) {
        if (entry.states.size === 0) {
          this.isBottomState = true;
          this.resources = new Map();
          this.lockOrderEdges = new Map();
          this.escapeRoots = new Set();
          this.mustPointsTo = new Map();
          return;
        }
        clonedRes.set(id, {
          protocolName: entry.protocolName,
          states: new Set(entry.states),
        });
      }
    }

    this.resources = clonedRes;
    this.lockOrderEdges =
      this.isBottomState || this.isTopState || !options?.lockOrderEdges
        ? new Map()
        : cloneEdgeMap(options.lockOrderEdges);
    this.escapeRoots =
      this.isBottomState || this.isTopState || !options?.escapeRoots ? new Set() : new Set(options.escapeRoots);
    this.mustPointsTo =
      this.isBottomState || this.isTopState || !options?.mustPointsTo ? new Map() : cloneEdgeMap(options.mustPointsTo);
  }

  static top(): TypestateState {
    return new TypestateState({ isTopState: true });
  }

  static bottom(): TypestateState {
    return new TypestateState({ isBottomState: true });
  }

  static empty(): TypestateState {
    return new TypestateState({ isBottomState: false, isTopState: false });
  }

  getResource(resourceId: string): TypestateResourceEntry | undefined {
    if (this.isBottomState || this.isTopState) return undefined;
    return this.resources.get(resourceId);
  }

  withResource(resourceId: string, protocol: TypestateProtocol, states: Iterable<string>): TypestateState {
    if (this.isBottomState) return this;
    const stateSet = new Set<string>(states);
    if (stateSet.size === 0) {
      return TypestateState.bottom();
    }
    const nextRes = new Map<string, TypestateResourceEntry>();
    for (const [k, v] of this.resources) {
      nextRes.set(k, { protocolName: v.protocolName, states: new Set(v.states) });
    }
    if (stateSet.size === protocol.states.length && protocol.states.every((s) => stateSet.has(s))) {
      nextRes.delete(resourceId);
    } else {
      nextRes.set(resourceId, { protocolName: protocol.name, states: stateSet });
    }
    return new TypestateState({
      isBottomState: false,
      isTopState: false,
      resources: nextRes,
      lockOrderEdges: this.lockOrderEdges,
      escapeRoots: this.escapeRoots,
      mustPointsTo: this.mustPointsTo,
    });
  }

  withLockOrderEdges(edges: ReadonlyMap<string, ReadonlySet<string>>): TypestateState {
    if (this.isBottomState) return this;
    return new TypestateState({
      isBottomState: false,
      isTopState: false,
      resources: this.resources,
      lockOrderEdges: edges,
      escapeRoots: this.escapeRoots,
      mustPointsTo: this.mustPointsTo,
    });
  }

  withEscapeGraph(
    escapeRoots: ReadonlySet<string>,
    mustPointsTo: ReadonlyMap<string, ReadonlySet<string>>,
  ): TypestateState {
    if (this.isBottomState) return this;
    return new TypestateState({
      isBottomState: false,
      isTopState: false,
      resources: this.resources,
      lockOrderEdges: this.lockOrderEdges,
      escapeRoots,
      mustPointsTo,
    });
  }

  clone(): TypestateState {
    return new TypestateState({
      isBottomState: this.isBottomState,
      isTopState: this.isTopState,
      resources: this.resources,
      lockOrderEdges: this.lockOrderEdges,
      escapeRoots: this.escapeRoots,
      mustPointsTo: this.mustPointsTo,
    });
  }
}

// =============================================================================
// TypestateDomain
// =============================================================================

/**
 * Formal `AbstractDomain<TypestateState>` supporting multi-protocol resource
 * verification, lock-order cycle detection, and heap escape reachability.
 */
export class TypestateDomain implements AbstractDomain<TypestateState> {
  readonly name = "TypestateDomain";
  private readonly protocols = new Map<string, TypestateProtocol>();

  constructor(extraProtocols: readonly TypestateProtocol[] = []) {
    for (const p of BUILTIN_TYPESTATE_PROTOCOLS) {
      this.protocols.set(p.name, p);
    }
    for (const p of extraProtocols) {
      this.protocols.set(p.name, p);
    }
  }

  registerProtocol(protocol: TypestateProtocol): void {
    this.protocols.set(protocol.name, protocol);
  }

  getProtocol(name: string): TypestateProtocol | undefined {
    return this.protocols.get(name);
  }

  top(): TypestateState {
    return TypestateState.top();
  }

  bottom(): TypestateState {
    return TypestateState.bottom();
  }

  empty(): TypestateState {
    return TypestateState.empty();
  }

  isBottom(state: TypestateState): boolean {
    return state.isBottomState;
  }

  isTop(state: TypestateState): boolean {
    return !state.isBottomState && state.isTopState;
  }

  private normalizeResources(state: TypestateState): Map<string, TypestateResourceEntry> {
    const out = new Map<string, TypestateResourceEntry>();
    for (const [id, entry] of state.resources) {
      const proto = this.protocols.get(entry.protocolName);
      if (proto && entry.states.size === proto.states.length && proto.states.every((s) => entry.states.has(s))) {
        continue;
      }
      out.set(id, entry);
    }
    return out;
  }

  isLeq(a: TypestateState, b: TypestateState): boolean {
    if (a.isBottomState) return true;
    if (b.isBottomState) return false;
    if (b.isTopState) return true;
    if (a.isTopState) return false;

    const aRes = this.normalizeResources(a);
    const bRes = this.normalizeResources(b);
    for (const [id, bEntry] of bRes) {
      const aEntry = aRes.get(id);
      if (!aEntry) return false;
      if (aEntry.protocolName !== bEntry.protocolName) return false;
      if (!setIsSubset(aEntry.states, bEntry.states)) return false;
    }

    if (!edgeMapIsSubset(a.lockOrderEdges, b.lockOrderEdges)) return false;
    if (!setIsSubset(b.escapeRoots, a.escapeRoots)) return false;
    if (!edgeMapIsSubset(b.mustPointsTo, a.mustPointsTo)) return false;
    return true;
  }

  join(a: TypestateState, b: TypestateState): TypestateState {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    if (a.isTopState || b.isTopState) return TypestateState.top();

    const aRes = this.normalizeResources(a);
    const bRes = this.normalizeResources(b);
    const joinedRes = new Map<string, TypestateResourceEntry>();

    for (const [id, aEntry] of aRes) {
      const bEntry = bRes.get(id);
      if (!bEntry) continue; // Missing in b means unconstrained (top); S ∪ top = top
      if (aEntry.protocolName !== bEntry.protocolName) continue;
      const union = setUnion(aEntry.states, bEntry.states);
      const proto = this.protocols.get(aEntry.protocolName);
      if (proto && union.size === proto.states.length && proto.states.every((s) => union.has(s))) {
        continue;
      }
      joinedRes.set(id, { protocolName: aEntry.protocolName, states: union });
    }

    return new TypestateState({
      isBottomState: false,
      isTopState: false,
      resources: joinedRes,
      lockOrderEdges: unionEdgeMaps(a.lockOrderEdges, b.lockOrderEdges),
      escapeRoots: setIntersection(a.escapeRoots, b.escapeRoots),
      mustPointsTo: intersectEdgeMaps(a.mustPointsTo, b.mustPointsTo),
    });
  }

  meet(a: TypestateState, b: TypestateState): TypestateState {
    if (a.isBottomState || b.isBottomState) return TypestateState.bottom();
    if (a.isTopState) return b.clone();
    if (b.isTopState) return a.clone();

    const aRes = this.normalizeResources(a);
    const bRes = this.normalizeResources(b);
    const metRes = new Map<string, TypestateResourceEntry>();
    const allIds = new Set<string>([...aRes.keys(), ...bRes.keys()]);

    for (const id of allIds) {
      const aEntry = aRes.get(id);
      const bEntry = bRes.get(id);
      if (aEntry && !bEntry) {
        metRes.set(id, aEntry);
      } else if (!aEntry && bEntry) {
        metRes.set(id, bEntry);
      } else if (aEntry && bEntry) {
        if (aEntry.protocolName !== bEntry.protocolName) {
          return TypestateState.bottom();
        }
        const inter = setIntersection(aEntry.states, bEntry.states);
        if (inter.size === 0) {
          return TypestateState.bottom();
        }
        metRes.set(id, { protocolName: aEntry.protocolName, states: inter });
      }
    }

    return new TypestateState({
      isBottomState: false,
      isTopState: false,
      resources: metRes,
      lockOrderEdges: intersectEdgeMaps(a.lockOrderEdges, b.lockOrderEdges),
      escapeRoots: setUnion(a.escapeRoots, b.escapeRoots),
      mustPointsTo: unionEdgeMaps(a.mustPointsTo, b.mustPointsTo),
    });
  }

  widen(a: TypestateState, b: TypestateState, _thresholds?: number[]): TypestateState {
    // All protocol state sets and resource sets are finite, so join converges.
    return this.join(a, b);
  }

  narrow(a: TypestateState, b: TypestateState): TypestateState {
    return this.meet(a, b);
  }

  clone(state: TypestateState): TypestateState {
    return state.clone();
  }

  equals(a: TypestateState, b: TypestateState): boolean {
    return this.isLeq(a, b) && this.isLeq(b, a);
  }

  // ---------------------------------------------------------------------------
  // Resource Initialization & Transition Transformers
  // ---------------------------------------------------------------------------

  initResource(
    state: TypestateState,
    resourceId: string,
    protocol: TypestateProtocol,
    initialStates?: Iterable<string>,
  ): TypestateState {
    if (state.isBottomState) return state;
    this.registerProtocol(protocol);
    const states = initialStates ? new Set(initialStates) : new Set([protocol.initialState]);
    return state.withResource(resourceId, protocol, states);
  }

  transition(
    state: TypestateState,
    resourceId: string,
    protocol: TypestateProtocol,
    op: string,
  ): TypestateTransitionResult {
    if (state.isBottomState) {
      return { state, violations: [] };
    }
    this.registerProtocol(protocol);

    const existing = state.getResource(resourceId);
    const currentStates: ReadonlySet<string> = existing ? existing.states : new Set([protocol.initialState]);

    const opTransitions = protocol.transitions.get(op) ?? [];
    const nextStates = new Set<string>();
    const badFromStates: string[] = [];

    for (const s of currentStates) {
      let matched = false;
      for (const tr of opTransitions) {
        if (tr.from.has(s)) {
          matched = true;
          if (typeof tr.to === "string") {
            nextStates.add(tr.to);
          } else {
            for (const target of tr.to) {
              nextStates.add(target);
            }
          }
        }
      }
      if (!matched) {
        badFromStates.push(s);
      }
    }

    const violations: TypestateViolation[] = [];
    if (badFromStates.length > 0) {
      const kind: "definite" | "possible" = badFromStates.length === currentStates.size ? "definite" : "possible";
      const firstBad = badFromStates[0] ?? protocol.initialState;
      const spec = protocol.invalidOpDiagnostic?.(resourceId, firstBad, op);
      violations.push({
        protocol: protocol.name,
        resourceId,
        op,
        currentStates: [...currentStates],
        kind,
        rule: spec?.rule ?? protocol.leakRule,
        message: spec
          ? spec.message(resourceId, firstBad, op)
          : `Invalid operation '${op}' on '${resourceId}' in states [${[...currentStates].join(", ")}]`,
      });
    }

    // Record lock-order edges when acquiring a mutex while holding other mutexes
    let nextState = nextStates.size > 0 ? state.withResource(resourceId, protocol, nextStates) : state;
    if (protocol.name === MUTEX_PROTOCOL.name && op === "lock" && nextStates.has("locked")) {
      const nextLockEdges = cloneEdgeMap(nextState.lockOrderEdges);
      for (const [otherId, otherEntry] of state.resources) {
        if (otherId === resourceId) continue;
        if (otherEntry.protocolName === MUTEX_PROTOCOL.name && otherEntry.states.has("locked")) {
          const targets = nextLockEdges.get(otherId);
          if (targets) {
            targets.add(resourceId);
          } else {
            nextLockEdges.set(otherId, new Set([resourceId]));
          }
        }
      }
      nextState = nextState.withLockOrderEdges(nextLockEdges);
    }

    return { state: nextState, violations };
  }

  /**
   * Narrows a resource's active typestate to a subset (e.g. after `if (fp != NULL)`).
   */
  assumeResourceStates(
    state: TypestateState,
    resourceId: string,
    protocol: TypestateProtocol,
    allowedStates: Iterable<string>,
  ): TypestateState {
    if (state.isBottomState) return state;
    this.registerProtocol(protocol);
    const existing = state.getResource(resourceId);
    const current = existing ? existing.states : new Set(protocol.states);
    const allowed = new Set(allowedStates);
    const narrowed = setIntersection(current, allowed);
    if (narrowed.size === 0) {
      return TypestateState.bottom();
    }
    return state.withResource(resourceId, protocol, narrowed);
  }

  // ---------------------------------------------------------------------------
  // Mutex Lock-Order Inversion Cycle Detection
  // ---------------------------------------------------------------------------

  /**
   * Detects lock-order inversion cycles such as `(A -> B)` vs `(B -> A)` in the
   * lock-acquisition graph.
   */
  detectLockOrderCycles(state: TypestateState): LockOrderCycle[] {
    if (state.isBottomState || state.isTopState) return [];
    const graph = state.lockOrderEdges;
    const nodes = [...graph.keys()].sort();
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const cycles: LockOrderCycle[] = [];
    const seenKeys = new Set<string>();

    const dfs = (u: string): void => {
      visited.add(u);
      onStack.add(u);
      stack.push(u);

      const neighbors = [...(graph.get(u) ?? [])].sort();
      for (const v of neighbors) {
        if (onStack.has(v)) {
          const idx = stack.indexOf(v);
          const rawCycle = [...stack.slice(idx), v];
          // Canonicalize cycle rotation for deduplication
          const ring = rawCycle.slice(0, -1);
          let minIdx = 0;
          for (let i = 1; i < ring.length; i++) {
            const cur = ring[i];
            const best = ring[minIdx];
            if (cur !== undefined && best !== undefined && cur < best) {
              minIdx = i;
            }
          }
          const canonicalRing = [...ring.slice(minIdx), ...ring.slice(0, minIdx)];
          const key = canonicalRing.join("->");
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            const cyclePath = [...canonicalRing, canonicalRing[0] ?? v];
            cycles.push({
              cycle: cyclePath,
              message: `Lock-order inversion cycle detected: ${cyclePath.join(" -> ")}`,
            });
          }
        } else if (!visited.has(v)) {
          dfs(v);
        }
      }

      stack.pop();
      onStack.delete(u);
    };

    for (const node of nodes) {
      if (!visited.has(node)) {
        dfs(node);
      }
    }
    return cycles;
  }

  // ---------------------------------------------------------------------------
  // Heap Escape & Reachability Helpers (MISRA 21.3 / 22.1)
  // ---------------------------------------------------------------------------

  /**
   * Registers an escape root (`"return"`, `"global:..."`, `"out:..."`) and
   * optionally binds it to point to `targetId`.
   */
  markEscapeRoot(state: TypestateState, rootId: string, targetId?: string): TypestateState {
    if (state.isBottomState) return state;
    const nextRoots = new Set(state.escapeRoots);
    nextRoots.add(rootId);
    const nextEdges = cloneEdgeMap(state.mustPointsTo);
    if (targetId !== undefined) {
      const targets = nextEdges.get(rootId);
      if (targets) {
        targets.add(targetId);
      } else {
        nextEdges.set(rootId, new Set([targetId]));
      }
    }
    return state.withEscapeGraph(nextRoots, nextEdges);
  }

  /**
   * Records a must-points-to edge `fromId -> toId` (e.g. `node -> nextAlloc`,
   * `return -> alloc1`, `global:head -> alloc1`, `out:res -> alloc1`).
   */
  addPointsTo(state: TypestateState, fromId: string, toId: string): TypestateState {
    if (state.isBottomState) return state;
    const nextRoots = new Set(state.escapeRoots);
    if (fromId === "return" || fromId.startsWith("global:") || fromId.startsWith("out:")) {
      nextRoots.add(fromId);
    }
    const nextEdges = cloneEdgeMap(state.mustPointsTo);
    const targets = nextEdges.get(fromId);
    if (targets) {
      targets.add(toId);
    } else {
      nextEdges.set(fromId, new Set([toId]));
    }
    return state.withEscapeGraph(nextRoots, nextEdges);
  }

  /**
   * Computes all heap allocation IDs reachable from `return`, globals, or out-parameters.
   */
  reachableFromEscapeRoots(state: TypestateState): Set<string> {
    const reachable = new Set<string>();
    if (state.isBottomState || state.isTopState) return reachable;

    const queue: string[] = [];
    for (const root of state.escapeRoots) {
      if (!reachable.has(root)) {
        reachable.add(root);
        queue.push(root);
      }
    }
    for (const from of state.mustPointsTo.keys()) {
      if ((from === "return" || from.startsWith("global:") || from.startsWith("out:")) && !reachable.has(from)) {
        reachable.add(from);
        queue.push(from);
      }
    }

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head];
      head++;
      if (cur === undefined) continue;
      const targets = state.mustPointsTo.get(cur);
      if (!targets) continue;
      for (const nxt of targets) {
        if (!reachable.has(nxt)) {
          reachable.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return reachable;
  }

  // ---------------------------------------------------------------------------
  // Scope-Exit Verification (Leaks, Unreleased Mutexes, Unescaped Heap Allocs)
  // ---------------------------------------------------------------------------

  checkScopeExit(state: TypestateState): TypestateViolation[] {
    if (state.isBottomState || state.isTopState) return [];

    const violations: TypestateViolation[] = [];
    const escapedHeapIds = this.reachableFromEscapeRoots(state);

    for (const [resourceId, entry] of state.resources) {
      const proto = this.protocols.get(entry.protocolName);
      if (!proto) continue;

      if (entry.protocolName === HEAP_LEAK_PROTOCOL.name && escapedHeapIds.has(resourceId)) {
        continue;
      }

      const nonTerminal = [...entry.states].filter((s) => !proto.terminalStates.has(s));
      if (nonTerminal.length > 0) {
        const kind: "definite" | "possible" = nonTerminal.length === entry.states.size ? "definite" : "possible";
        violations.push({
          protocol: proto.name,
          resourceId,
          op: "<scope_exit>",
          currentStates: [...entry.states],
          kind,
          rule: proto.leakRule,
          message: proto.leakMessage(resourceId, [...entry.states]),
        });
      }
    }

    return violations;
  }
}
