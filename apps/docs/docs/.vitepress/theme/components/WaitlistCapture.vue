<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useNetworkOrigin } from "../util/network";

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
      "Leave your work or academic email and what you are modeling. We review requests continuously and send invitations to modelscript.net.",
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

const submitting = ref(false);
const successMessage = ref("");
const errorMessage = ref("");

watch(
  () => props.defaultPlan,
  (next) => {
    if (next) plan.value = next;
  },
);

onMounted(() => {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    utmSource.value = params.get("utm_source") ?? "";
    utmMedium.value = params.get("utm_medium") ?? "";
    utmCampaign.value = params.get("utm_campaign") ?? "";
  }
});

const disciplines = [
  "Modelica / Multi-Domain",
  "SysML v2 / MBSE / ReqIF",
  "Power Grids (PSS/E, PSCAD, OpenDSS)",
  "Aerospace / Robotics / Multibody",
  "CAD / FEA / CFD (STEP, OpenSCAD)",
  "Fluids / Process / Nuclear",
  "Electronics / EDA / SPICE / Verilog",
  "Chemistry / Bio / Medical",
  "AI Agents / MCP Tooling",
  "Other",
];

const plans = [
  { value: "early-access", label: "Early Access (modelscript.net)" },
  { value: "enterprise", label: "Enterprise Appliance — Air-Gapped / SSO / HPC" },
  { value: "design-partner", label: "Design Partner Pilot / Feedback" },
  { value: "oem", label: "Commercial / OEM Licensing Inquiry" },
];

const mailtoFallback = computed(() => {
  const subject = `[ModelScript ${plan.value}] Early Access / Inquiry`;
  return `mailto:sales@modelscript.org?subject=${encodeURIComponent(subject)}`;
});

async function handleSubmit(): Promise<void> {
  errorMessage.value = "";
  successMessage.value = "";

  const trimmedEmail = email.value.trim();
  if (!trimmedEmail || !trimmedEmail.includes("@")) {
    errorMessage.value = "Please enter a valid email address.";
    return;
  }

  submitting.value = true;
  try {
    const endpoint = `${networkOrigin.value.replace(/\/$/, "")}/api/v1/waitlist/apply`;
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
      }),
    });

    const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
    if (!res.ok) {
      errorMessage.value = data.error || "Could not submit your request. Please try again.";
      return;
    }

    successMessage.value =
      data.message ||
      "You're on the list! We review requests continuously and will follow up at your email.";
    emit("submitted", { email: trimmedEmail, plan: plan.value });
  } catch {
    errorMessage.value = "Could not reach modelscript.net right now. You can also email sales@modelscript.org directly.";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="ms-waitlist" :class="`ms-waitlist--${mode}`">
    <template v-if="mode === 'inline'">
      <form v-if="!successMessage" class="ms-waitlist-inline" @submit.prevent="handleSubmit">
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
          placeholder="you@company.com or .edu"
          class="ms-input"
          :disabled="submitting"
        />
        <label class="ms-sr-only" for="ms-inline-discipline">Primary domain</label>
        <select
          id="ms-inline-discipline"
          v-model="discipline"
          class="ms-select"
          :disabled="submitting"
        >
          <option v-for="d in disciplines" :key="d" :value="d">{{ d }}</option>
        </select>
        <button type="submit" class="ms-submit" :disabled="submitting">
          {{ submitting ? "Submitting…" : submitLabel }}
        </button>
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
            <label for="ms-wl-email">Work or academic email *</label>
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
            <label for="ms-wl-plan">Interest / Plan</label>
            <select id="ms-wl-plan" v-model="plan" class="ms-select" :disabled="submitting">
              <option v-for="p in plans" :key="p.value" :value="p.value">{{ p.label }}</option>
            </select>
          </div>
        </div>

        <div class="ms-row">
          <div class="ms-field">
            <label for="ms-wl-name">Full name</label>
            <input
              id="ms-wl-name"
              v-model="fullName"
              type="text"
              autocomplete="name"
              placeholder="Optional"
              class="ms-input"
              :disabled="submitting"
            />
          </div>
          <div class="ms-field">
            <label for="ms-wl-org">Organization / University</label>
            <input
              id="ms-wl-org"
              v-model="organization"
              type="text"
              autocomplete="organization"
              placeholder="Optional"
              class="ms-input"
              :disabled="submitting"
            />
          </div>
        </div>

        <div class="ms-field">
          <label for="ms-wl-discipline">Primary domain / format</label>
          <select id="ms-wl-discipline" v-model="discipline" class="ms-select" :disabled="submitting">
            <option v-for="d in disciplines" :key="d" :value="d">{{ d }}</option>
          </select>
        </div>

        <div class="ms-field">
          <label for="ms-wl-statement">What are you modeling, or what feedback do you have?</label>
          <textarea
            id="ms-wl-statement"
            v-model="statement"
            rows="3"
            placeholder="Formats you use, team size, air-gap/compliance needs, or feature requests…"
            class="ms-textarea"
            :disabled="submitting"
          />
        </div>

        <p v-if="errorMessage" class="ms-status ms-status--err" role="alert">
          {{ errorMessage }}
          <a :href="mailtoFallback">Email sales@modelscript.org</a>
        </p>

        <div class="ms-form-footer">
          <button type="submit" class="ms-submit" :disabled="submitting">
            {{ submitting ? "Submitting…" : submitLabel }}
          </button>
          <span class="ms-hint">
            Prefer email? <a :href="mailtoFallback">sales@modelscript.org</a>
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

.ms-waitlist-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: stretch;
}

.ms-waitlist-inline .ms-input {
  flex: 1 1 210px;
  min-width: 0;
}

.ms-waitlist-inline .ms-select {
  flex: 1 1 190px;
  min-width: 0;
}

.ms-waitlist-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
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
  border-color: var(--vp-c-brand-1);
}

.ms-textarea {
  resize: vertical;
  min-height: 76px;
}

.ms-submit {
  border: 0;
  border-radius: 8px;
  background: var(--vp-c-brand-1);
  color: var(--vp-c-white, #fff);
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  padding: 10px 18px;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 0.15s ease;
}

.ms-submit:hover:not(:disabled) {
  opacity: 0.9;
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
