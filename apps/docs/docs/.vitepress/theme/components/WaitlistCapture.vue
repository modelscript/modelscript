<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "../i18n";
import { useNetworkOrigin } from "../util/network";
import MsSelect from "./MsSelect.vue";

const { isRtl, t } = useI18n();

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
      theme?: "auto" | "light" | "dark";
    },
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const props = withDefaults(
  defineProps<{
    mode?: "inline" | "card";
    source?: string;
    defaultPlan?: string;
    heading?: string;
    description?: string;
    submitLabel?: string;
  }>(),
  {
    mode: "card",
    source: "docs",
    defaultPlan: "early-access",
    heading: "Request early access or share feedback",
    description:
      "Leave your work or academic email and a non-confidential summary of what you are modeling. Do not submit confidential, proprietary, or sensitive information — submissions carry no expectation of privacy to the fullest extent permitted by applicable law.",
    submitLabel: "Join Early Access",
  },
);

const emit = defineEmits<{
  submitted: [payload: { email: string; plan: string }];
}>();

const { networkOrigin } = useNetworkOrigin();

const email = ref("");
const fullName = ref("");
const organization = ref("");
const discipline = ref("Modelica / Multi-Domain");
const plan = ref(props.defaultPlan);
const statement = ref("");
const website = ref(""); // honeypot

const utmSource = ref("");
const utmMedium = ref("");
const utmCampaign = ref("");

const turnstileSiteKey = ref<string>(
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_TURNSTILE_SITE_KEY || "").trim(),
);
const captchaToken = ref("");
const turnstileContainerRef = ref<HTMLElement | null>(null);
let turnstileWidgetId: string | undefined;

const submitting = ref(false);
const successMessage = ref("");
const errorMessage = ref("");

watch(
  () => props.defaultPlan,
  (next) => {
    if (next) plan.value = next;
  },
);

function renderTurnstileWidget(): void {
  if (typeof window === "undefined") return;
  const sitekey = turnstileSiteKey.value;
  const container = turnstileContainerRef.value;
  if (!sitekey || !container || !window.turnstile || turnstileWidgetId) return;

  turnstileWidgetId = window.turnstile.render(container, {
    sitekey,
    theme: "auto",
    callback: (token: string) => {
      captchaToken.value = token;
      if (errorMessage.value.toLowerCase().includes("captcha")) {
        errorMessage.value = "";
      }
    },
    "expired-callback": () => {
      captchaToken.value = "";
    },
    "error-callback": () => {
      captchaToken.value = "";
    },
  });
}

function loadTurnstileScript(): void {
  if (typeof window === "undefined" || !turnstileSiteKey.value) return;
  if (window.turnstile) {
    void nextTick(renderTurnstileWidget);
    return;
  }
  const existing = document.querySelector<HTMLScriptElement>(
    'script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]',
  );
  if (existing) {
    existing.addEventListener("load", () => void nextTick(renderTurnstileWidget), { once: true });
    return;
  }
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.async = true;
  script.defer = true;
  script.onload = () => void nextTick(renderTurnstileWidget);
  document.head.appendChild(script);
}

onMounted(async () => {
  if (typeof window === "undefined") return;

  const params = new URLSearchParams(window.location.search);
  utmSource.value = params.get("utm_source") ?? "";
  utmMedium.value = params.get("utm_medium") ?? "";
  utmCampaign.value = params.get("utm_campaign") ?? "";

  if (!turnstileSiteKey.value) {
    try {
      const cfgUrl = `${networkOrigin.value.replace(/\/$/, "")}/api/v1/waitlist/config`;
      const res = await fetch(cfgUrl);
      if (res.ok) {
        const cfg = (await res.json()) as { turnstileEnabled?: boolean; turnstileSiteKey?: string };
        if (cfg.turnstileEnabled && cfg.turnstileSiteKey) {
          turnstileSiteKey.value = cfg.turnstileSiteKey.trim();
        }
      }
    } catch {
      // Ignore config fetch failure; server will enforce Turnstile when configured
    }
  }

  if (turnstileSiteKey.value) {
    await nextTick();
    loadTurnstileScript();
  }
});

onBeforeUnmount(() => {
  if (typeof window !== "undefined" && window.turnstile && turnstileWidgetId) {
    try {
      window.turnstile.remove(turnstileWidgetId);
    } catch {
      // ignore
    }
    turnstileWidgetId = undefined;
  }
});

const disciplines = computed(() => [
  { value: "Modelica / Multi-Domain", label: t("wl.disc.modelica") },
  { value: "SysML v2 / MBSE / ReqIF", label: t("wl.disc.sysml") },
  { value: "Power Grids (PSS/E, PSCAD, OpenDSS)", label: t("wl.disc.power") },
  { value: "Aerospace / Robotics / Multibody", label: t("wl.disc.aero") },
  { value: "CAD / FEA / CFD (STEP, OpenSCAD)", label: t("wl.disc.cad") },
  { value: "Fluids / Process / Nuclear", label: t("wl.disc.fluids") },
  { value: "Electronics / EDA / SPICE / Verilog", label: t("wl.disc.eda") },
  { value: "Chemistry / Bio / Medical", label: t("wl.disc.bio") },
  { value: "AI Agents / MCP Tooling", label: t("wl.disc.ai") },
  { value: "Other", label: t("wl.disc.other") },
]);

const plans = computed(() => [
  { value: "early-access", label: t("wl.plan.early") },
  { value: "enterprise", label: t("wl.plan.ent") },
  { value: "design-partner", label: t("wl.plan.partner") },
  { value: "oem", label: t("wl.plan.oem") },
]);

const mailtoFallback = computed(() => {
  const subject = `[ModelScript ${plan.value}] Early Access / Inquiry`;
  return `mailto:sales@modelscript.org?subject=${encodeURIComponent(subject)}`;
});

function resetCaptcha(): void {
  captchaToken.value = "";
  if (typeof window !== "undefined" && window.turnstile && turnstileWidgetId) {
    try {
      window.turnstile.reset(turnstileWidgetId);
    } catch {
      // ignore
    }
  }
}

async function handleSubmit(): Promise<void> {
  errorMessage.value = "";
  successMessage.value = "";

  const trimmedEmail = email.value.trim();
  if (!trimmedEmail || !trimmedEmail.includes("@")) {
    errorMessage.value = "Please enter a valid email address.";
    return;
  }

  if (turnstileSiteKey.value && !captchaToken.value) {
    errorMessage.value = "Please complete the CAPTCHA verification first.";
    return;
  }

  submitting.value = true;
  try {
    const endpoint = `${networkOrigin.value.replace(/\/$/, "")}/api/v1/waitlist/inquiry`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: trimmedEmail,
        fullName: fullName.value.trim() || undefined,
        organization: organization.value.trim() || undefined,
        discipline: discipline.value || undefined,
        statement: statement.value.trim() || undefined,
        plan: plan.value || undefined,
        source: props.source,
        utmSource: utmSource.value || undefined,
        utmMedium: utmMedium.value || undefined,
        utmCampaign: utmCampaign.value || undefined,
        website: website.value || undefined,
        captchaToken: captchaToken.value || undefined,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    if (!res.ok) {
      resetCaptcha();
      errorMessage.value = data.error || "Could not send your request. Please try again.";
      return;
    }

    successMessage.value =
      data.message ||
      "Thanks! Your request has been sent to the ModelScript team — we'll reply to your email shortly.";
    emit("submitted", { email: trimmedEmail, plan: plan.value });
  } catch {
    resetCaptcha();
    errorMessage.value = "Could not reach modelscript.net right now. You can also email sales@modelscript.org directly.";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="ms-waitlist" :class="`ms-waitlist--${mode}`">
    <template v-if="mode === 'inline'">
      <form v-if="!successMessage" class="ms-waitlist-inline-wrap" @submit.prevent="handleSubmit">
        <div class="ms-waitlist-inline">
          <input
            v-model="website"
            type="text"
            name="website"
            tabindex="-1"
            autocomplete="off"
            class="ms-hp"
            aria-hidden="true"
          />
          <label class="ms-sr-only" for="ms-inline-email">Work or academic email</label>
          <input
            id="ms-inline-email"
            v-model="email"
            type="email"
            required
            autocomplete="email"
            :placeholder="t('wl.inlineEmailPlaceholder')"
            class="ms-input"
            :disabled="submitting"
          />
          <label class="ms-sr-only" for="ms-inline-discipline">Primary domain</label>
          <div class="ms-select-inline">
            <MsSelect
              id="ms-inline-discipline"
              v-model="discipline"
              :options="disciplines"
              aria-label="Primary domain"
              :disabled="submitting"
            />
          </div>
          <button type="submit" class="ms-submit" :disabled="submitting">
            {{ submitting ? t("wl.sending") : submitLabel }}
          </button>
        </div>
        <div v-if="turnstileSiteKey" ref="turnstileContainerRef" class="ms-turnstile" />
      </form>
      <p v-if="successMessage" class="ms-status ms-status--ok" role="status">{{ successMessage }}</p>
      <p v-else-if="errorMessage" class="ms-status ms-status--err" role="alert">
        {{ errorMessage }}
        <a :href="mailtoFallback">Email sales@modelscript.org</a>
      </p>
    </template>

    <template v-else>
      <div class="ms-card-head">
        <h3>{{ heading }}</h3>
        <p>{{ description }}</p>
      </div>

      <div v-if="successMessage" class="ms-status ms-status--ok" role="status">
        {{ successMessage }}
      </div>

      <form v-else class="ms-waitlist-form" @submit.prevent="handleSubmit">
        <input
          v-model="website"
          type="text"
          name="website"
          tabindex="-1"
          autocomplete="off"
          class="ms-hp"
          aria-hidden="true"
        />

        <div class="ms-row">
          <div class="ms-field">
            <label for="ms-wl-email">{{ t("wl.email") }}</label>
            <input
              id="ms-wl-email"
              v-model="email"
              type="email"
              required
              autocomplete="email"
              placeholder="engineer@organization.com"
              class="ms-input"
              :disabled="submitting"
            />
          </div>
          <div class="ms-field">
            <label for="ms-wl-plan">{{ t("wl.plan") }}</label>
            <MsSelect id="ms-wl-plan" v-model="plan" :options="plans" :disabled="submitting" />
          </div>
        </div>

        <div class="ms-row">
          <div class="ms-field">
            <label for="ms-wl-name">{{ t("wl.name") }}</label>
            <input
              id="ms-wl-name"
              v-model="fullName"
              type="text"
              autocomplete="name"
              :placeholder="t('wl.optional')"
              class="ms-input"
              :disabled="submitting"
            />
          </div>
          <div class="ms-field">
            <label for="ms-wl-org">{{ t("wl.org") }}</label>
            <input
              id="ms-wl-org"
              v-model="organization"
              type="text"
              autocomplete="organization"
              :placeholder="t('wl.optional')"
              class="ms-input"
              :disabled="submitting"
            />
          </div>
        </div>

        <div class="ms-field">
          <label for="ms-wl-discipline">{{ t("wl.discipline") }}</label>
          <MsSelect id="ms-wl-discipline" v-model="discipline" :options="disciplines" :disabled="submitting" />
        </div>

        <div class="ms-field">
          <label for="ms-wl-statement">{{ t("wl.statement") }}</label>
          <textarea
            id="ms-wl-statement"
            v-model="statement"
            rows="3"
            :placeholder="t('wl.placeholder')"
            class="ms-textarea"
            :disabled="submitting"
          />
        </div>

        <div v-if="turnstileSiteKey" ref="turnstileContainerRef" class="ms-turnstile" />

        <p v-if="errorMessage" class="ms-status ms-status--err" role="alert">
          {{ errorMessage }}
          <a :href="mailtoFallback">Email sales@modelscript.org</a>
        </p>

        <div class="ms-form-footer">
          <button type="submit" class="ms-submit" :disabled="submitting">
            {{ submitting ? "Sending…" : submitLabel }}
          </button>
          <span class="ms-hint">
            No expectation of privacy (<a href="/privacy">Privacy Policy</a>); do not send confidential info. Prefer email? <a :href="mailtoFallback">sales@modelscript.org</a>
          </span>
        </div>
      </form>
    </template>
  </div>
</template>

<style scoped>
.ms-hp {
  position: absolute;
  left: -9999px;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.ms-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.ms-waitlist--card {
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  padding: 24px;
  margin: 20px 0;
}

.ms-card-head h3 {
  margin: 0 0 6px;
  font-size: 18px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-card-head p {
  margin: 0 0 18px;
  font-size: 14px;
  color: var(--vp-c-text-2);
  line-height: 1.5;
}

.ms-waitlist-inline-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ms-waitlist-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.ms-waitlist-inline .ms-input {
  flex: 1 1 210px;
  min-width: 0;
  height: 42px;
  box-sizing: border-box;
  padding: 0 12px;
  line-height: 1.4;
}

.ms-waitlist-inline .ms-select-inline {
  flex: 1 1 190px;
  min-width: 0;
  height: 42px;
  display: flex;
  align-items: stretch;
}

.ms-waitlist-inline .ms-select-inline :deep(.ms-primer-select) {
  height: 100%;
  display: flex;
}

.ms-waitlist-inline .ms-select-inline :deep(.ms-primer-select__trigger) {
  height: 100%;
  box-sizing: border-box;
  padding: 0 12px;
}

.ms-waitlist-inline .ms-submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 42px;
  box-sizing: border-box;
  padding: 0 18px;
  line-height: 1;
}

.ms-waitlist-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ms-turnstile {
  min-height: 65px;
}

.ms-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.ms-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ms-field label {
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.ms-input,
.ms-select,
.ms-textarea {
  width: 100%;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font: inherit;
  font-size: 14px;
  padding: 9px 12px;
  transition: border-color 0.15s ease;
}

.ms-input:focus,
.ms-select:focus,
.ms-textarea:focus {
  outline: none;
  border-color: var(--ms-focus-border);
  box-shadow: var(--ms-focus-ring);
}

.ms-select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 34px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 12px center;
  cursor: pointer;
}

.ms-textarea {
  resize: vertical;
  min-height: 76px;
}

.ms-submit {
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 8px;
  background: linear-gradient(135deg, #0891b2 0%, #0284c7 52%, #4f46e5 100%);
  color: #ffffff;
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  padding: 10px 18px;
  cursor: pointer;
  white-space: nowrap;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.25),
    0 6px 18px -6px rgba(14, 116, 144, 0.42);
  transition:
    transform 0.15s ease,
    box-shadow 0.2s ease,
    opacity 0.15s ease;
}

.ms-submit:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.32),
    0 10px 24px -6px rgba(34, 211, 238, 0.48),
    0 4px 12px -4px rgba(99, 102, 241, 0.4);
}

.ms-submit:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.ms-form-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 4px;
}

.ms-hint {
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.ms-hint a,
.ms-status a {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
}

.ms-status {
  margin: 10px 0 0;
  font-size: 13.5px;
  line-height: 1.5;
  padding: 10px 12px;
  border-radius: 8px;
}

.ms-status--ok {
  background: color-mix(in srgb, var(--vp-c-green-1, #10b981) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-green-1, #10b981) 35%, transparent);
  color: var(--vp-c-text-1);
}

.ms-status--err {
  background: color-mix(in srgb, var(--vp-c-danger-1, #ef4444) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-danger-1, #ef4444) 35%, transparent);
  color: var(--vp-c-text-1);
}

@media (max-width: 640px) {
  .ms-row {
    grid-template-columns: 1fr;
  }
}
</style>

<style>
.dark .ms-waitlist .ms-select {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
}

.dark .ms-waitlist .ms-submit {
  background: linear-gradient(135deg, #0891b2 0%, #0284c7 52%, #6366f1 100%);
}
</style>
