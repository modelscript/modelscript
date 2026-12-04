<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";

export interface MsSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: readonly (string | MsSelectOption)[];
    id?: string;
    disabled?: boolean;
    ariaLabel?: string;
    title?: string;
    placeholder?: string;
    size?: "sm" | "md";
    active?: boolean;
  }>(),
  {
    id: undefined,
    disabled: false,
    ariaLabel: undefined,
    title: undefined,
    placeholder: "Select…",
    size: "md",
    active: false,
  },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: string): void;
}>();

const rootRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);
const listRef = ref<HTMLUListElement | null>(null);
const isOpen = ref(false);
const openUpward = ref(false);
const highlightedIndex = ref(-1);

const normalizedOptions = computed<MsSelectOption[]>(() =>
  props.options.map((opt) => (typeof opt === "string" ? { value: opt, label: opt } : opt)),
);

const selectedOption = computed<MsSelectOption | undefined>(() =>
  normalizedOptions.value.find((opt) => opt.value === props.modelValue),
);

const displayLabel = computed<string>(() => selectedOption.value?.label ?? props.placeholder);

function findFirstEnabled(from = 0, dir = 1): number {
  const opts = normalizedOptions.value;
  if (opts.length === 0) return -1;
  for (let step = 0; step < opts.length; step++) {
    const idx = (from + dir * step + opts.length) % opts.length;
    if (!opts[idx]?.disabled) return idx;
  }
  return -1;
}

function updatePlacement(): void {
  const rect = triggerRef.value?.getBoundingClientRect();
  if (!rect || typeof window === "undefined") {
    openUpward.value = false;
    return;
  }
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  openUpward.value = spaceBelow < 260 && spaceAbove > spaceBelow;
}

function openMenu(): void {
  if (props.disabled) return;
  updatePlacement();
  isOpen.value = true;
  const currentIdx = normalizedOptions.value.findIndex((o) => o.value === props.modelValue && !o.disabled);
  highlightedIndex.value = currentIdx >= 0 ? currentIdx : findFirstEnabled(0, 1);
  void nextTick(() => {
    scrollHighlightedIntoView();
  });
}

function closeMenu(focusTrigger = false): void {
  if (!isOpen.value) return;
  isOpen.value = false;
  highlightedIndex.value = -1;
  if (focusTrigger) {
    triggerRef.value?.focus();
  }
}

function toggleMenu(): void {
  if (isOpen.value) {
    closeMenu(false);
  } else {
    openMenu();
  }
}

function selectOption(opt: MsSelectOption): void {
  if (opt.disabled) return;
  emit("update:modelValue", opt.value);
  closeMenu(true);
}

function scrollHighlightedIntoView(): void {
  const list = listRef.value;
  if (!list || highlightedIndex.value < 0) return;
  const el = list.children[highlightedIndex.value] as HTMLElement | undefined;
  el?.scrollIntoView({ block: "nearest" });
}

function moveHighlight(dir: 1 | -1): void {
  const opts = normalizedOptions.value;
  if (opts.length === 0) return;
  const start = highlightedIndex.value < 0 ? (dir > 0 ? 0 : opts.length - 1) : highlightedIndex.value + dir;
  const next = findFirstEnabled(start, dir);
  if (next >= 0) {
    highlightedIndex.value = next;
    void nextTick(scrollHighlightedIntoView);
  }
}

function onTriggerKeyDown(e: KeyboardEvent): void {
  if (props.disabled) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (!isOpen.value) {
      openMenu();
    } else {
      moveHighlight(1);
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (!isOpen.value) {
      openMenu();
    } else {
      moveHighlight(-1);
    }
  } else if (e.key === "Home" && isOpen.value) {
    e.preventDefault();
    highlightedIndex.value = findFirstEnabled(0, 1);
    void nextTick(scrollHighlightedIntoView);
  } else if (e.key === "End" && isOpen.value) {
    e.preventDefault();
    highlightedIndex.value = findFirstEnabled(normalizedOptions.value.length - 1, -1);
    void nextTick(scrollHighlightedIntoView);
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    if (!isOpen.value) {
      openMenu();
    } else if (highlightedIndex.value >= 0) {
      const opt = normalizedOptions.value[highlightedIndex.value];
      if (opt) selectOption(opt);
    }
  } else if (e.key === "Escape" && isOpen.value) {
    e.preventDefault();
    e.stopPropagation();
    closeMenu(true);
  } else if (e.key === "Tab" && isOpen.value) {
    closeMenu(false);
  }
}

function onDocumentPointerDown(e: PointerEvent): void {
  if (!isOpen.value) return;
  const target = e.target as Node | null;
  if (target && rootRef.value && !rootRef.value.contains(target)) {
    closeMenu(false);
  }
}

onMounted(() => {
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", onDocumentPointerDown);
  }
});

onBeforeUnmount(() => {
  if (typeof document !== "undefined") {
    document.removeEventListener("pointerdown", onDocumentPointerDown);
  }
});
</script>

<template>
  <div
    ref="rootRef"
    class="ms-primer-select"
    :class="[`ms-primer-select--${size}`, { 'is-open': isOpen, 'is-disabled': disabled, 'is-active': active }]"
  >
    <button
      :id="id"
      ref="triggerRef"
      type="button"
      role="combobox"
      class="ms-primer-select__trigger"
      :disabled="disabled"
      :aria-label="ariaLabel"
      :title="title"
      aria-haspopup="listbox"
      :aria-expanded="isOpen ? 'true' : 'false'"
      @click="toggleMenu"
      @keydown="onTriggerKeyDown"
    >
      <span class="ms-primer-select__label">{{ displayLabel }}</span>
      <svg
        class="ms-primer-select__chevron"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
      >
        <path
          d="M12.78 5.22a.749.749 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.06 0L3.22 6.28a.749.749 0 1 1 1.06-1.06L8 8.939l3.72-3.719a.749.749 0 0 1 1.06 0Z"
        />
      </svg>
    </button>

    <ul
      v-if="isOpen"
      ref="listRef"
      role="listbox"
      class="ms-primer-select__menu"
      :class="{ 'is-upward': openUpward }"
      :aria-label="ariaLabel || title || 'Options'"
    >
      <li
        v-for="(opt, idx) in normalizedOptions"
        :key="opt.value"
        role="option"
        :aria-selected="opt.value === modelValue ? 'true' : 'false'"
        :aria-disabled="opt.disabled ? 'true' : 'false'"
        class="ms-primer-select__option"
        :class="{
          'is-selected': opt.value === modelValue,
          'is-highlighted': idx === highlightedIndex,
          'is-disabled': Boolean(opt.disabled),
        }"
        @mouseenter="highlightedIndex = idx"
        @mousedown.prevent="selectOption(opt)"
      >
        <span class="ms-primer-select__check" aria-hidden="true">
          <svg v-if="opt.value === modelValue" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
            <path
              d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"
            />
          </svg>
        </span>
        <span class="ms-primer-select__option-text">{{ opt.label }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.ms-primer-select {
  position: relative;
  display: inline-block;
  width: 100%;
  min-width: 0;
}

.ms-primer-select__trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font: inherit;
  font-size: 14px;
  line-height: 1.4;
  padding: 9px 12px;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease,
    box-shadow 0.15s ease;
}

.ms-primer-select--sm .ms-primer-select__trigger {
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 10px;
}

.ms-primer-select.is-active .ms-primer-select__trigger {
  border-color: var(--ms-border-strong, var(--vp-c-divider));
  font-weight: 600;
}

.ms-primer-select__trigger:hover:not(:disabled) {
  border-color: var(--ms-border-strong, var(--vp-c-divider));
  background: var(--ms-surface-hover, var(--vp-c-bg-soft));
}

.ms-primer-select__trigger:focus-visible,
.ms-primer-select.is-open .ms-primer-select__trigger {
  outline: none;
  border-color: var(--ms-focus-border);
  box-shadow: var(--ms-focus-ring);
}

.ms-primer-select__trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ms-primer-select__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ms-primer-select__chevron {
  flex-shrink: 0;
  color: var(--vp-c-text-2);
  transition: transform 0.15s ease;
}

.ms-primer-select.is-open .ms-primer-select__chevron {
  transform: rotate(180deg);
}

.ms-primer-select__menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 100%;
  width: max-content;
  max-width: min(360px, calc(100vw - 32px));
  max-height: 280px;
  overflow-y: auto;
  z-index: 60;
  margin: 0;
  padding: 6px;
  list-style: none;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, var(--vp-c-bg));
  box-shadow:
    0 12px 28px -8px rgba(15, 23, 42, 0.22),
    0 4px 10px -4px rgba(15, 23, 42, 0.12);
}

.ms-primer-select__menu.is-upward {
  top: auto;
  bottom: calc(100% + 6px);
}

.ms-primer-select__option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 13px;
  line-height: 1.35;
  color: var(--vp-c-text-1);
  cursor: pointer;
  user-select: none;
  transition: background-color 0.1s ease;
}

.ms-primer-select__option.is-highlighted:not(.is-disabled),
.ms-primer-select__option:hover:not(.is-disabled) {
  background: var(--ms-surface-hover, var(--vp-c-bg-soft));
}

.ms-primer-select__option.is-selected {
  font-weight: 600;
}

.ms-primer-select__option.is-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.ms-primer-select__check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--vp-c-text-1);
}

.ms-primer-select__option-text {
  flex: 1;
  min-width: 0;
}
</style>
