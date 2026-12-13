<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, useRoute } from "vitepress";
import DefaultTheme from "vitepress/theme";
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, watch } from "vue";
import DocBreadcrumbs from "./components/DocBreadcrumbs.vue";
import LanguageHeader from "./components/LanguageHeader.vue";
import PostFooter from "./components/PostFooter.vue";
import PostHeader from "./components/PostHeader.vue";
import SiteFooter from "./components/SiteFooter.vue";
import { applyDocumentDirection, initI18n, syncLocaleWithRoute, useI18n } from "./i18n";
import { isModelScriptPlatformUrl, useNetworkOrigin, useWorkbenchUrls, withThemeParam } from "./util/network";

const NotFound = defineAsyncComponent(() => import("./components/NotFound.vue"));
const LanguageExample = defineAsyncComponent(() => import("./components/LanguageExample.vue"));

const { Layout } = DefaultTheme;
const route = useRoute();
const { frontmatter, isDark, page } = useData();
const { networkOrigin } = useNetworkOrigin();
const { editorUrl, studioUrl } = useWorkbenchUrls();
let lastTrackedPath = "";

function recordDocsPageView(rawPath: string): void {
  if (!inBrowser || typeof window === "undefined") return;
  if (import.meta.env.VITE_ENABLE_DOCS_ANALYTICS !== "true") return;
  const hostname = window.location.hostname || "";
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".localhost")
  ) {
    return;
  }
  const cleanPath = (rawPath || "/").split(/[?#]/)[0] || "/";
  if (cleanPath === lastTrackedPath) return;
  lastTrackedPath = cleanPath;

  const endpoint = `${networkOrigin.value.replace(/\/$/, "")}/api/v1/analytics/pageview`;
  const referrer = typeof document !== "undefined" && document.referrer ? document.referrer : undefined;
  const payload = JSON.stringify({ path: cleanPath, surface: "docs", ...(referrer ? { referrer } : {}) });
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(endpoint, new Blob([payload], { type: "text/plain" }));
      return;
    }
  } catch {
    // Fall back to keepalive fetch below
  }
  if (typeof fetch === "function") {
    fetch(endpoint, {
      method: "POST",
      keepalive: true,
      mode: "cors",
      credentials: "omit",
      headers: { "Content-Type": "text/plain" },
      body: payload,
    }).catch(() => {});
  }
}
const isLanguageDetailPage = computed(
  () => route.path.startsWith("/languages/") && !route.path.startsWith("/languages/overview"),
);
const isBlogPost = computed(() => {
  const inBlog = route.path.startsWith("/blog/") || (page.value.relativePath ?? "").startsWith("blog/");
  return inBlog && typeof frontmatter.value.slug === "string" && frontmatter.value.slug.trim().length > 0;
});

function syncLocalOriginLinks(): void {
  if (!inBrowser) return;
  const theme = isDark.value ? "dark" : "light";

  const allLinks = document.querySelectorAll<HTMLAnchorElement>("a[href]");
  allLinks.forEach((a) => {
    const rawHref = a.getAttribute("href") || "";
    if (!isModelScriptPlatformUrl(rawHref, networkOrigin.value)) return;
    const nextHref = withThemeParam(rawHref, theme);
    if (rawHref !== nextHref) {
      a.setAttribute("href", nextHref);
    }
  });
}

function syncNavScrollState(): void {
  if (!inBrowser || typeof window === "undefined" || typeof document === "undefined") return;
  document.documentElement.classList.toggle("ms-nav-scrolled", window.scrollY > 8);
}

const { locale, t } = useI18n();

function syncNavTranslations(): void {
  if (!inBrowser || typeof document === "undefined") return;
  const brandSpan = document.querySelector<HTMLElement>(".VPNavBarTitle a.title > span");
  if (brandSpan) {
    brandSpan.textContent = t("brand.name");
  }
  const searchPh = document.querySelector<HTMLElement>(".DocSearch-Button-Placeholder");
  if (searchPh) {
    searchPh.textContent = t("nav.search");
  }
  const outlineTitle = document.querySelector<HTMLElement>(".VPDocAsideOutline .outline-title");
  if (outlineTitle) {
    outlineTitle.textContent = t("nav.onThisPage");
  }
  const editLink = document.querySelector<HTMLElement>(".VPDocFooter .edit-link-button");
  if (editLink) {
    for (const node of Array.from(editLink.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
        node.textContent = t("nav.editPage");
        break;
      }
    }
  }
  const searchKeys = document.querySelectorAll<HTMLElement>(".DocSearch-Button-Key");
  if (searchKeys.length >= 1 && searchKeys[0]) {
    const first = searchKeys[0];
    if (locale.value === "ar" && first.textContent?.trim() === "Ctrl") {
      first.textContent = "تحكم";
    } else if (locale.value !== "ar" && first.textContent?.trim() === "تحكم") {
      first.textContent = "Ctrl";
    }
  }
  const navLinks = document.querySelectorAll<HTMLAnchorElement>(".VPNavBarMenu .VPNavBarMenuLink");
  navLinks.forEach((el) => {
    const href = el.getAttribute("href") || "";
    if (href.includes("/blog")) el.textContent = t("nav.blog");
    else if (href.includes("/pricing")) el.textContent = t("nav.pricing");
    else if (href.includes("/contact")) el.textContent = t("nav.contact");
  });

  const SIDEBAR_AR: Record<string, string> = {
    "Getting Started": "البداية",
    "Introduction": "مقدمة",
    "Installation": "التثبيت",
    "Cleanroom Standard Libraries": "المكتبات القياسية النظيفة",
    "Physical AI, RLVR & Datasets": "الذكاء الفيزيائي وRLVR والبيانات",
    "RLVR, Datasets & Compact SLMs": "RLVR والبيانات ونماذج SLM",
    "AI Agents & MCP Workflows": "وكلاء الذكاء وسير عمل MCP",
    "26-Oracle Theory Coordinator": "منسق النظريات (26 محكّماً)",
    "MCP Server & IDE Workbench": "خادم MCP وبيئة IDE",
    "Enterprise, Air-Gap & HPC": "المؤسسات والعزل وHPC",
    "Air-Gapped Enterprise Appliance": "منظومة المؤسسات المعزولة",
    "InfoSec, Compliance & Procurement": "الأمان والامتثال والمشتريات",
    "Sharded Polyglot HPC Sweeps": "مسح HPC متعدد الصيغ",
    "CI/CD & GitHub Actions": "التكامل المستمر CI/CD",
    "Enterprise Administration": "إدارة المؤسسات",
    "Pricing & Sovereign Pilots": "الأسعار والتجارب السيادية",
    "Domain & Engineering Guides": "أدلة المجالات والهندسة",
    "Digital EDA & Open PDKs": "التصميم الرقمي وPDK المفتوح",
    "Unit Manufacturing Processes": "عمليات التصنيع الوحدية",
    "Generative Factory Compiler": "مترجم المصانع التوليدي",
    "Bio & Chemical Engineering": "الهندسة الحيوية والكيميائية",
    "Spatial Canvas, 3D & WebXR": "اللوحة المكانية و3D وWebXR",
    "Coexistence & Migration Guides": "أدلة التعايش والترحيل",
    "ALM & API Integration": "تكامل ALM وواجهة API",
    "Embedding Artifacts": "تضمين المخرجات",
    "Programmatic SDKs & Examples": "حزم SDK البرمجية والأمثلة",
    "Toolchain Reference": "مرجع سلسلة الأدوات",
    "CLI Overview": "نظرة عامة على CLI",
    "CLI Command Reference": "مرجع أوامر CLI",
    "Optimal Power Flow (OPF) CLI": "أوامر تدفق الطاقة الأمثل (OPF)",
    "Polyglot Languages Matrix": "مصفوفة اللغات متعددة الصيغ",
    "Compiler Linter Rules": "قواعد مدقق المترجم",
    "SysML v2 Lints & Formal": "تدقيق SysML v2 والتحقق الرسمي",
    "Radiology & Surgical CAS": "الأشعة والجراحة المساعدة",
    "Standards & Export Formats": "المعايير وصيغ التصدير",
    "ModelScript Commons & Network": "مشاع وشبكة مودل سكريبت",
    "Commons & Network Overview": "نظرة عامة على المشاع والشبكة",
    "Package Registry": "سجل الحزم",
    "Federated Engineering Memory": "الذاكرة الهندسية الموحدة",
    "Workflow Replacement Guide": "دليل استبدال سير العمل",
    "Cloud HPC Simulation": "محاكاة HPC السحابية",
    "Self-Hosting Guide": "دليل الاستضافة الذاتية",
    "ActivityPub Federation": "اتحاد ActivityPub",
    "Company & Governance": "الشركة والحوكمة",
    "About ModelScript": "عن مودل سكريبت",
    "Contact": "تواصل معنا",
    "Security": "الأمان",
    "Privacy Policy": "سياسة الخصوصية",
    "Terms of Service": "شروط الخدمة",
    "Trademark Policy": "سياسة العلامة التجارية",
    "Cookie Policy": "سياسة ملفات الارتباط",
  };

  document.querySelectorAll<HTMLElement>(".VPSidebar .VPSidebarItem .text").forEach((el) => {
    if (!el.dataset["enLabel"]) {
      el.dataset["enLabel"] = (el.textContent || "").trim();
    }
    const enLabel = el.dataset["enLabel"];
    if (locale.value === "ar") {
      if (SIDEBAR_AR[enLabel]) el.textContent = SIDEBAR_AR[enLabel]!;
    } else {
      el.textContent = enLabel;
    }
  });
}

onMounted(() => {
  initI18n(route.path);
  syncLocaleWithRoute(route.path);
  syncLocalOriginLinks();
  syncNavTranslations();
  recordDocsPageView(route.path);
  syncNavScrollState();
  if (inBrowser && typeof window !== "undefined") {
    window.addEventListener("scroll", syncNavScrollState, { passive: true });
  }
});

onUnmounted(() => {
  if (inBrowser && typeof window !== "undefined") {
    window.removeEventListener("scroll", syncNavScrollState);
  }
});

watch(
  () => route.path,
  (nextPath) => {
    syncLocaleWithRoute(nextPath);
  },
  { flush: "sync" },
);

watch(
  [() => route.path, locale, editorUrl, studioUrl, isDark, networkOrigin],
  ([nextPath]) => {
    applyDocumentDirection(locale.value);
    nextTick(() => {
      applyDocumentDirection(locale.value);
      syncLocalOriginLinks();
      syncNavTranslations();
      syncNavScrollState();
    });
    recordDocsPageView(nextPath);
  },
  { flush: "post" },
);
</script>

<template>
  <Layout>
    <template #doc-before>
      <PostHeader v-if="isBlogPost" />
      <DocBreadcrumbs v-if="!isBlogPost" />
      <LanguageHeader v-if="isLanguageDetailPage" />
      <LanguageExample v-if="isLanguageDetailPage" />
    </template>
    <template #doc-after>
      <PostFooter v-if="isBlogPost" />
    </template>
    <template #not-found>
      <NotFound />
    </template>
    <template #layout-bottom>
      <SiteFooter />
    </template>
  </Layout>
</template>


