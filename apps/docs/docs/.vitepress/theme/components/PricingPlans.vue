<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import WaitlistCapture from "./WaitlistCapture.vue";

const { isRtl, t } = useI18n();

interface Plan {
  id: string;
  name: string;
  audience: string;
  priceLabel: string;
  priceNote: string;
  summary: string;
  features: string[];
  ctaLabel: string;
  ctaHref?: string;
  badge?: string;
}

const plans = computed<Plan[]>(() =>
  isRtl.value
    ? [
        {
          id: "community",
          name: "المجتمع والأكاديميا",
          audience: "المهندسون، ومختبرات الجامعات والأبحاث العامة، والمصادر المفتوحة، والتقييم الداخلي",
          priceLabel: "$0",
          priceNote: "مجاني للأبد · AGPL-3.0",
          summary: `مترجمات نظيفة المصدر، و${METRICS.cleanroomStdlibs} مكتبة قياسية مدمجة، ومُحكّم بـ ${METRICS.theoryOracles} محكّماً، وبيئات RLVR وأدوات البيانات في متصفحك أو طرفيتك.`,
          features: [
            "ترجمة ومحاكاة WebAssembly غير محدودة في المتصفح",
            `${METRICS.cleanroomStdlibs} مكتبة قياسية نظيفة مدمجة (دون تراخيص مقفلة)`,
            "أداة سطر الأوامر (msx)، وإضافة VS Code، وخادم MCP",
            "حزمة RLVR (modelscript-rlvr) ومترجم البيانات ونماذج WebGPU SLM",
            "وصول معاينة مبكر إلى مجموعات بيانات ومعايير ModelScript Commons",
            "نسخة مجتمعية قابلة للاستضافة الذاتية ودعم مجتمع GitHub",
          ],
          ctaLabel: "ابدأ مجاناً",
          ctaHref: "/guide/getting-started",
        },
        {
          id: "enterprise",
          name: "منظومة المؤسسات المعزولة",
          audience: "مراكز البحث والتطوير، وشركات الطاقة، والطيران والفضاء، والمختبرات الحكومية",
          priceLabel: "مخصص",
          priceNote: "ترخيص سنوي · تواصل معنا",
          summary:
            "نشر مستقل ومعزول تماماً عن الشبكة لمودل سكريبت للتحقق الرسمي، ومسح 100 ألف حالة HPC، وتدريب الذكاء الفيزيائي السيادي على مستودعاتك الداخلية.",
          features: [
            "كل ما في نسخة المجتمع، بالإضافة إلى كامل النسخة المؤسسية (ee/)",
            "حاويات معزولة عن الشبكة (Docker / Kubernetes) بتراخيص Ed25519 محلية",
            "مصنع ذكاء فيزيائي سيادي: بيانات بأربع بوابات ومجمعات Slurm RLVR",
            "حوكمة الذكاء للمستأجرين (allowPretrain / allowPosttrain) وصفر تسرب",
            "تسجيل دخول موحد SAML 2.0 / OIDC، وRBAC، وضوابط NERC CIP / CEII / ITAR",
            "حاسوب فائق Slurm محلي، وتوائم رقمية، وتوليد كود HIL/AUTOSAR/PLC",
            "دعم فني للمهمات الحرجة على مدار 24 ساعة وإعداد مخصص للتجربة",
          ],
          ctaLabel: "اطلب تقييم المؤسسات",
          badge: "تجربة 30 يوماً متاحة",
        },
      ]
    : [
        {
          id: "community",
          name: "Community & Academic",
          audience: "Engineers, university & public research labs, open source, and internal evaluation",
          priceLabel: "$0",
          priceNote: "free forever · AGPL-3.0",
          summary: `Clean-room compilers, ${METRICS.cleanroomStdlibs} built-in standard libraries, ${METRICS.theoryOracles}-oracle verification, RLVR gyms, and dataset tools in your browser or terminal.`,
          features: [
            "Unlimited in-browser WebAssembly compilation & simulation",
            `${METRICS.cleanroomStdlibs} built-in clean-room standard libraries (zero vendor dongles)`,
            "Local CLI (msx), VS Code extension, and MCP agent server",
            "RLVR SDK (modelscript-rlvr), msx ml-dataset compiler & WebGPU SLMs",
            "Early preview access to ModelScript Commons datasets & benchmarks",
            "Self-hostable Community Edition & GitHub community support",
          ],
          ctaLabel: "Get started free",
          ctaHref: "/guide/getting-started",
        },
        {
          id: "enterprise",
          name: "Enterprise Appliance",
          audience: "Corporate R&D, utilities, aerospace, and government laboratories",
          priceLabel: "Custom",
          priceNote: "annual license · contact us",
          summary:
            "A zero-egress, self-contained deployment of ModelScript for air-gapped verification, 100k-case HPC sweeps, and sovereign Physical AI training on internal vaults.",
          features: [
            "Everything in Community, plus full Enterprise Edition (ee/)",
            "Air-gapped container appliance (Docker / Kubernetes) with offline Ed25519 licensing",
            "Sovereign Physical AI factory: private 4-gate datasets & Slurm RLVR worker pools",
            "Tenant AI governance (allowPretrain / allowPosttrain) & zero external egress",
            "SAML 2.0 / OIDC SSO, multi-org RBAC, and NERC CIP / FERC CEII / ITAR / FDA 21 CFR Part 11 controls",
            "On-premise Slurm HPC, digital twins, HIL/AUTOSAR/PLC codegen, and PLM/CAE bridges",
            "24-hour mission-critical support and dedicated pilot onboarding",
          ],
          ctaLabel: "Request Enterprise Evaluation",
          badge: "30-Day Pilot Available",
        },
      ],
);

/* Comparison table */
interface Row {
  feature: string;
  values: [string, string];
}
const columns = computed(() => [t("pricing.colCommunity"), t("pricing.colEnterprise")]);

const sections = computed<{ title: string; rows: Row[] }[]>(() =>
  isRtl.value
    ? [
        {
          title: "الترخيص والنشر",
          rows: [
            { feature: "الرخصة", values: ["AGPL-3.0-or-later", "رخصة المؤسسات"] },
            { feature: "في المتصفح، CLI، وVS Code، وMCP", values: ["نعم", "نعم"] },
            { feature: "نشر معزول عن الشبكة (Air-gapped)", values: ["—", "نعم"] },
            { feature: "ميزات النسخة المؤسسية (ee/)", values: ["—", "نعم"] },
          ],
        },
        {
          title: "النمذجة والمحاكاة والحوسبة الفائقة",
          rows: [
            { feature: `مترجمات متعددة الصيغ، ${METRICS.cleanroomStdlibs} مكتبة، و${METRICS.theoryOracles} محكّماً`, values: ["نعم", "نعم"] },
            { feature: "تنسيق Slurm HPC وKubernetes المفهرس محلياً", values: ["—", "نعم"] },
            { feature: "التوائم الرقمية ومؤرخ TimescaleDB/MQTT", values: ["—", "نعم"] },
          ],
        },
        {
          title: "الذكاء الفيزيائي وRLVR والبيانات المعتمدة",
          rows: [
            { feature: "حزمة RLVR المحلية، ومترجم البيانات، وWebGPU SLMs", values: ["نعم", "نعم"] },
            { feature: "موسوعة ModelScript Commons والبيانات المفتوحة (معاينة)", values: ["نعم", "نسخة معزولة"] },
            { feature: "عناقيد Slurm RLVR المعزولة والتدريب السيادي", values: ["—", "نعم"] },
            { feature: "حوكمة الذكاء للمستأجرين وسجل التتبع", values: ["—", "نعم"] },
          ],
        },
        {
          title: "الأمان والامتثال والتكامل",
          rows: [
            { feature: "المستودعات الخاصة وسجلات الحزم", values: ["نعم", "نعم"] },
            { feature: "صلاحيات RBAC متعددة المؤسسات والتحرير التشاركي الفوري", values: ["—", "نعم"] },
            { feature: "تسجيل الدخول الموحد SAML 2.0 / OIDC", values: ["—", "نعم"] },
            { feature: "سجلات التدقيق والموافقات ووثائق الامتثال", values: ["—", "نعم"] },
            { feature: "توليد كود HIL وAUTOSAR وPLC وجسور PLM/CAE", values: ["—", "نعم"] },
            { feature: "الدعم الفني", values: ["المجتمع (GitHub)", "اتفاقية SLA على مدار 24 ساعة"] },
          ],
        },
      ]
    : [
        {
          title: "Licensing & Deployment",
          rows: [
            { feature: "License", values: ["AGPL-3.0-or-later", "Enterprise License"] },
            { feature: "In-browser, CLI, VS Code & MCP server", values: ["Yes", "Yes"] },
            { feature: "Air-gapped offline deployment", values: ["—", "Yes"] },
            { feature: "Enterprise Edition (ee/) features", values: ["—", "Yes"] },
          ],
        },
        {
          title: "Modeling, Simulation & HPC",
          rows: [
            { feature: `Polyglot compilers, ${METRICS.cleanroomStdlibs} clean-room stdlibs & ${METRICS.theoryOracles} theory oracles`, values: ["Yes", "Yes"] },
            { feature: "On-premise Slurm HPC & K8s Indexed Job orchestration", values: ["—", "Yes"] },
            { feature: "Digital twins & TimescaleDB/MQTT historian", values: ["—", "Yes"] },
          ],
        },
        {
          title: "Physical AI, RLVR & Certified Datasets",
          rows: [
            { feature: "Local RLVR SDK (modelscript-rlvr), msx ml-dataset & WebGPU SLMs", values: ["Yes", "Yes"] },
            { feature: "ModelScript Commons encyclopedia & open datasets (preview)", values: ["Yes", "Offline Mirror"] },
            { feature: "Air-gapped Slurm RLVR worker clusters & sovereign vault training", values: ["—", "Yes"] },
            { feature: "Tenant AI governance (allowPretrain / allowPosttrain) & audit lineage", values: ["—", "Yes"] },
          ],
        },
        {
          title: "Security, Compliance & Integrations",
          rows: [
            { feature: "Private repositories & package registries", values: ["Yes", "Yes"] },
            { feature: "Multi-org RBAC & real-time multi-user co-editing", values: ["—", "Yes"] },
            { feature: "SAML 2.0 / OIDC single sign-on", values: ["—", "Yes"] },
            { feature: "Audit logs, approvals & compliance documentation", values: ["—", "Yes"] },
            { feature: "HIL, AUTOSAR, PLC codegen & PLM/CAE bridges", values: ["—", "Yes"] },
            { feature: "Support", values: ["Community (GitHub)", "24-hour mission-critical SLA"] },
          ],
        },
      ],
);

const waitlistSectionRef = ref<HTMLElement | null>(null);

function scrollToInquiry(): void {
  waitlistSectionRef.value?.scrollIntoView({ behavior: "smooth", block: "start" });
}
</script>

<template>
  <div class="pricing">
    <div class="grid two">
      <section v-for="p in plans" :key="p.id" class="card" :aria-labelledby="`plan-${p.id}`">
        <span v-if="p.badge" class="badge badge-pilot">{{ p.badge }}</span>
        <h2 :id="`plan-${p.id}`" class="name">{{ p.name }}</h2>
        <p class="audience">{{ p.audience }}</p>
        <p class="price">
          <span class="amount" :class="{ 'contact-heading': !p.ctaHref }">{{ p.priceLabel }}</span>
          <span class="unit">{{ p.priceNote }}</span>
        </p>
        <p class="summary">{{ p.summary }}</p>
        <ul>
          <li v-for="f in p.features" :key="f">{{ f }}</li>
        </ul>
        <a v-if="p.ctaHref" class="cta cta-primary" :href="p.ctaHref">{{ p.ctaLabel }}</a>
        <button v-else type="button" class="cta" @click="scrollToInquiry">{{ p.ctaLabel }}</button>
      </section>
    </div>

    <div id="enterprise-evaluation" ref="waitlistSectionRef" class="pricing-waitlist">
      <WaitlistCapture
        mode="card"
        source="pricing"
        default-plan="enterprise"
        :heading="t('pricing.heading')"
        :description="
          isRtl
            ? 'شارك نظرة عامة غير سرية عن بيئة النشر أو الصيغ أو أهداف التجربة — أو تواصل معنا عبر sales@modelscript.org.'
            : 'Share a non-confidential overview of your deployment environment, formats, or pilot goals — or reach us at sales@modelscript.org. Submissions carry no expectation of privacy to the fullest extent permitted by applicable law.'
        "
        :submit-label="t('pricing.submit')"
      />
    </div>

    <h2 id="compare-plans">{{ t("pricing.compare") }}</h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Edition comparison table, scrollable">
      <table>
        <thead>
          <tr>
            <th scope="col">{{ t("pricing.feature") }}</th>
            <th v-for="c in columns" :key="c" scope="col">{{ c }}</th>
          </tr>
        </thead>
        <template v-for="s in sections" :key="s.title">
          <tbody>
            <tr class="section">
              <th :colspan="columns.length + 1" scope="colgroup">{{ s.title }}</th>
            </tr>
            <tr v-for="r in s.rows" :key="r.feature">
              <th scope="row">{{ r.feature }}</th>
              <td v-for="(v, i) in r.values" :key="i" :class="{ none: v === '—' }">
                <span v-if="v === '—'" aria-label="Not included">—</span>
                <template v-else>{{ v }}</template>
              </td>
            </tr>
          </tbody>
        </template>
      </table>
    </div>
  </div>
</template>

<style scoped>
button.cta {
  width: 100%;
  font: inherit;
  cursor: pointer;
}
.pricing-waitlist {
  margin-top: 28px;
  scroll-margin-top: 84px;
}
.cta:focus-visible,
.table-wrap:focus-visible {
  outline: 2px solid var(--ms-focus-border);
  outline-offset: 2px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 20px;
  margin: 20px 0 8px;
}
.card {
  position: relative;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  padding: 24px;
  background: var(--vp-c-bg-soft);
  transition: border-color 0.2s ease, transform 0.2s ease;
}
.card:hover {
  border-color: var(--ms-border-strong);
}
.badge {
  position: absolute;
  top: -12px;
  left: 24px;
  z-index: 1;
  background-color: var(--vp-c-bg-soft);
  background: color-mix(in srgb, var(--vp-c-brand-1) 12%, var(--vp-c-bg-soft));
  color: var(--vp-c-brand-1);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 2px 10px;
  border-radius: 999px;
  max-width: calc(100% - 48px);
}
.badge.badge-pilot {
  background-color: var(--vp-c-bg-soft);
  background: color-mix(in srgb, var(--ms-tier-alpha, #38bdf8) 12%, var(--vp-c-bg-soft));
  color: var(--ms-tier-alpha, #38bdf8);
  border-color: var(--ms-tier-alpha-border, rgba(56, 189, 248, 0.45));
}
.name {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: 20px;
  line-height: 1.3;
  letter-spacing: 0;
}
.audience {
  line-height: 1.45;
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-2);
  min-height: 2.6em;
}
.price {
  line-height: 1.2;
  margin: 12px 0 4px;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
}
.amount {
  font-size: 34px;
  font-weight: 800;
  color: var(--vp-c-text-1);
}
.amount.contact-heading {
  font-size: 28px;
  line-height: 1.15;
}
.unit {
  line-height: 1.4;
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.summary {
  margin: 8px 0 12px;
  font-size: 14px;
  line-height: 1.5;
}
.card ul {
  list-style: none;
  padding: 0;
  margin: 0 0 20px;
  flex: 1;
  font-size: 14px;
  line-height: 1.5;
}
.card li {
  position: relative;
  padding-left: 22px;
  margin: 6px 0;
}
.card li::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 0.5em;
  width: 6px;
  height: 11px;
  border: solid var(--vp-c-brand-1);
  border-width: 0 2px 2px 0;
  transform: translateY(-50%) rotate(45deg);
}
.cta {
  display: block;
  text-align: center;
  padding: 10px 16px;
  border-radius: 8px;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid var(--vp-c-border);
  background: var(--vp-c-bg-elv);
  color: var(--vp-c-text-1);
}
.cta-primary {
  background: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-white, #fff);
}
.cta:hover {
  border-color: var(--vp-c-brand-1);
}
.cta-primary:hover {
  opacity: 0.92;
}
.table-wrap {
  overflow: auto;
  max-height: 80vh;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  margin: 16px 0;
}
table {
  border-collapse: separate;
  border-spacing: 0;
  width: 100%;
  min-width: 520px;
  margin: 0;
  display: table;
  font-size: 13px;
}
thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--vp-c-bg-soft);
  text-align: center;
  white-space: nowrap;
}
thead th:first-child,
tbody th[scope="row"] {
  position: sticky;
  left: 0;
  text-align: left;
  background: var(--vp-c-bg);
  min-width: 220px;
}
thead th:first-child {
  z-index: 3;
  background: var(--vp-c-bg-soft);
}
td,
th {
  padding: 10px 14px;
  border-bottom: 1px solid var(--vp-c-divider);
  text-align: center;
}
tr.section th {
  text-align: left;
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--vp-c-text-2);
}
td.none {
  color: var(--vp-c-text-3);
}
</style>
